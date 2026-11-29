// The Portfolio sheet's rows (PRI-1768 memo §1.3, §2, §3.3): one row per security, its tax lots beneath, a Total row.
// Pure: values in, values out. No Excel calls, no network, nothing opened here. Basis, price and term come from model.ts.

import { holdingPrice, lotBasis, lotTerm, withBasis, type ApiRow, type Cell } from "./model.ts";
import { accountLabel } from "./picker.ts";

export const COLUMN_KEYS = {
  ticker: "cellar:ticker",
  name: "cellar:name",
  totalShares: "cellar:total_shares",
  price: "cellar:price",
  priceSource: "cellar:price_source",
  totalValue: "cellar:total_value",
  pct: "cellar:pct",
  costBasis: "cellar:cost_basis",
  gainLoss: "cellar:gain_loss",
  purchaseDate: "cellar:purchase_date",
  term: "cellar:term",
  lots: "cellar:lots",
  securityKey: "cellar:security_key",
} as const;

export const accountColumnKey = (accountId: string) => `acct:${accountId}`;

export interface PortfolioAccount {
  id: string;
  /** Header text, from `accountLabel`. */
  label: string;
  /** `acct:<Account ID>`: the column's key in the hidden key row. */
  key: string;
}

export interface PortfolioRow {
  kind: "security" | "lot" | "total";
  /** The Security key column: `TICKER:VTI`, `CUSIP:922908769`, `lot:<Lot ID>`; the Total row has none. */
  key: string;
  /** A value for every column key (blank is ""). Dates are "YYYY-MM-DD" strings; % of portfolio is a fraction. */
  cells: Record<string, Cell>;
}

export interface Portfolio {
  /** Accounts that hold something, in label order. */
  accounts: PortfolioAccount[];
  /** Securities by Total value (largest first), each followed by its lot rows, then Total. */
  rows: PortfolioRow[];
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const sum = (xs: readonly number[]): number | undefined => (xs.length === 0 ? undefined : xs.reduce((a, b) => a + b, 0));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const shares = (n: number) => String(Number(n.toFixed(4)));

interface Position {
  h: ApiRow;
  id: string;
  accountId: string;
  /** Every key this position can be known by. The strongest of a linked group is chosen later. */
  keys: string[];
}

/** Union-find over keys, so a position that carries both ticker and CUSIP ties the two together. */
class Links {
  private parent = new Map<string, string>();
  find(k: string): string {
    let p = this.parent.get(k);
    if (p === undefined) {
      this.parent.set(k, k);
      return k;
    }
    while (p !== this.parent.get(p)) p = this.parent.get(p)!;
    this.parent.set(k, p);
    return p;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

/** Strongest key in a linked group: ticker, then a real security id, then a CUSTOM id, then the name. */
const rank = (k: string) => (k.startsWith("TICKER:") ? 0 : k.startsWith("CUSTOM:") ? 2 : k.startsWith("NAME:") || k.startsWith("HOLDING:") ? 3 : 1);

export function buildPortfolio(held: readonly ApiRow[], lots: readonly ApiRow[], accounts: readonly ApiRow[], today: Date = new Date()): Portfolio {
  const accountById = new Map(accounts.map((a) => [String(a.id), a]));
  const labelOf = (id: string) => {
    const a = accountById.get(id);
    return a ? accountLabel(a) : "";
  };
  const scope = (id: string) => {
    const a = accountById.get(id);
    return text(a?.institutionName) ?? text(a?.connectionId) ?? "";
  };

  // Same basis rule as the Holdings sheet: lots first, and a position with any lot lacking a basis gets none.
  const withCost = withBasis(held, lots);
  const links = new Links();
  const positions: Position[] = withCost.map((h) => {
    const accountId = String(h.accountId);
    const sym = text(h.symbol)?.toUpperCase();
    const sid = text(h.securityId);
    const type = (text(h.securityIdType) ?? "ID").toUpperCase();
    const custom = type === "CUSTOM";
    const ticker = sym ? `TICKER:${sym}` : undefined;
    const idKey = sid ? (custom ? `CUSTOM:${scope(accountId)}:${sid}` : `${type}:${sid}`) : undefined;
    const name = text(h.holdingName) ?? text(h.description);
    const keys = [ticker, idKey].filter((k): k is string => k !== undefined);
    if (keys.length === 0) keys.push(name ? `NAME:${name}` : `HOLDING:${String(h.id)}`);
    keys.forEach((k) => links.find(k));
    for (const k of keys.slice(1)) links.union(keys[0]!, k);
    return { h, id: String(h.id), accountId, keys };
  });

  const groups = new Map<string, Position[]>();
  const members = new Map<string, Set<string>>();
  for (const p of positions) {
    const root = links.find(p.keys[0]!);
    groups.set(root, [...(groups.get(root) ?? []), p]);
    const set = members.get(root) ?? new Set<string>();
    p.keys.forEach((k) => set.add(k));
    members.set(root, set);
  }

  const lotsByHolding = new Map<string, ApiRow[]>();
  for (const l of lots) lotsByHolding.set(String(l.holdingId), [...(lotsByHolding.get(String(l.holdingId)) ?? []), l]);

  const heldAccountIds = [...new Set(positions.map((p) => p.accountId))];
  const accountCols: PortfolioAccount[] = heldAccountIds
    .map((id) => ({ id, label: labelOf(id), key: accountColumnKey(id) }))
    .sort((a, b) => cmp(a.label, b.label) || cmp(a.id, b.id));

  interface Built { row: PortfolioRow; lotRows: PortfolioRow[]; value: number | undefined; basis: number | undefined; gain: number | undefined }
  const built: Built[] = [];

  for (const [root, group] of groups) {
    const key = [...members.get(root)!].sort((a, b) => rank(a) - rank(b) || cmp(a, b))[0]!;
    const cells: Record<string, Cell> = blankCells(accountCols);
    const ticker = key.startsWith("TICKER:") ? key.slice(7) : (group.map((p) => text(p.h.symbol)).find(Boolean) ?? "");
    const rawName = group.map((p) => text(p.h.holdingName) ?? text(p.h.description)).find(Boolean);
    const sid = group.map((p) => text(p.h.securityId)).find(Boolean);
    let name = rawName ?? sid ?? "";
    if (key.startsWith("CUSTOM:")) {
      const inst = scope(group[0]!.accountId);
      if (inst) name = `${name} (${inst})`;
    }

    const perAccount = new Map<string, number>();
    const units: number[] = [];
    for (const p of group) {
      const u = num(p.h.units);
      if (u === undefined) continue;
      units.push(u);
      perAccount.set(p.accountId, (perAccount.get(p.accountId) ?? 0) + u);
    }
    for (const [id, u] of perAccount) cells[accountColumnKey(id)] = u;
    const totalShares = sum(units);

    const mvs = group.map((p) => num(p.h.marketValue));
    const value = sum(mvs.filter((v): v is number => v !== undefined));
    const bases = group.map((p) => num(p.h.costBasis));
    const basis = bases.some((b) => b === undefined) ? undefined : sum(bases as number[]);
    const gain = value !== undefined && basis !== undefined && mvs.every((v) => v !== undefined) ? value - basis : undefined;

    // Price: reported beats derived; within a kind, the latest price date (else the account's as-of date).
    let best: { price: number; source: string; date: string; reported: boolean } | undefined;
    for (const p of group) {
      const hp = holdingPrice(p.h);
      if (!hp) continue;
      const date = (text(p.h.currentUnitPriceDate) ?? text(accountById.get(p.accountId)?.asOf) ?? "").slice(0, 10);
      const cand = { price: hp.price, source: hp.source, date, reported: hp.source === "Reported" };
      if (!best || (cand.reported && !best.reported) || (cand.reported === best.reported && cand.date > best.date)) best = cand;
    }

    const myLots = group.flatMap((p) => (lotsByHolding.get(p.id) ?? []).map((l) => ({ l, accountId: p.accountId })));
    const lotQty = sum(myLots.map(({ l }) => num(l.quantity)).filter((q): q is number => q !== undefined));
    let lotsText: string;
    if (myLots.length === 0) lotsText = "None reported";
    else if (totalShares !== undefined && lotQty !== undefined && Math.abs(lotQty - totalShares) > 1e-6) lotsText = `Lots cover ${shares(lotQty)} of ${shares(totalShares)} shares`;
    else lotsText = `${myLots.length} ${myLots.length === 1 ? "lot" : "lots"}`;

    Object.assign(cells, {
      [COLUMN_KEYS.ticker]: ticker,
      [COLUMN_KEYS.name]: name,
      [COLUMN_KEYS.totalShares]: totalShares ?? "",
      [COLUMN_KEYS.price]: best?.price ?? "",
      [COLUMN_KEYS.priceSource]: best?.source ?? "",
      [COLUMN_KEYS.totalValue]: value ?? "",
      [COLUMN_KEYS.costBasis]: basis ?? "",
      [COLUMN_KEYS.gainLoss]: gain ?? "",
      [COLUMN_KEYS.lots]: lotsText,
      [COLUMN_KEYS.securityKey]: key,
    });

    const lotRows: PortfolioRow[] = myLots
      .slice()
      .sort((a, b) => cmp(String(a.l.originalPurchaseDate ?? ""), String(b.l.originalPurchaseDate ?? "")) || cmp(String(a.l.id), String(b.l.id)))
      .map(({ l, accountId }) => {
        const lc = blankCells(accountCols);
        const q = num(l.quantity);
        const b = lotBasis(l);
        const v = num(l.currentValue);
        if (q !== undefined) lc[accountColumnKey(accountId)] = q;
        Object.assign(lc, {
          [COLUMN_KEYS.name]: `Lot · ${labelOf(accountId)}`,
          [COLUMN_KEYS.totalShares]: q ?? "",
          [COLUMN_KEYS.totalValue]: v ?? "",
          [COLUMN_KEYS.costBasis]: b?.value ?? "",
          [COLUMN_KEYS.gainLoss]: b && v !== undefined ? v - b.value : "",
          [COLUMN_KEYS.purchaseDate]: text(l.originalPurchaseDate) ?? "",
          [COLUMN_KEYS.term]: lotTerm(l.originalPurchaseDate, today) ?? "",
          [COLUMN_KEYS.securityKey]: `lot:${String(l.id)}`,
        });
        return { kind: "lot" as const, key: `lot:${String(l.id)}`, cells: lc };
      });

    built.push({ row: { kind: "security", key, cells }, lotRows, value, basis, gain });
  }

  built.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity) || cmp(a.row.key, b.row.key));

  const totalValue = sum(built.map((b) => b.value).filter((v): v is number => v !== undefined));
  for (const b of built) if (b.value !== undefined && totalValue) b.row.cells[COLUMN_KEYS.pct] = b.value / totalValue;

  const totalBasis = built.some((b) => b.basis === undefined) ? undefined : sum(built.map((b) => b.basis!));
  const totalCells = blankCells(accountCols);
  Object.assign(totalCells, {
    [COLUMN_KEYS.name]: "Total",
    [COLUMN_KEYS.totalValue]: totalValue ?? "",
    [COLUMN_KEYS.pct]: totalValue ? 1 : "",
    [COLUMN_KEYS.costBasis]: totalBasis ?? "",
    [COLUMN_KEYS.gainLoss]: built.every((b) => b.gain !== undefined) ? (sum(built.map((b) => b.gain!)) ?? "") : "",
  });

  return {
    accounts: accountCols,
    rows: [...built.flatMap((b) => [b.row, ...b.lotRows]), { kind: "total", key: "", cells: totalCells }],
  };
}

function blankCells(accountCols: readonly PortfolioAccount[]): Record<string, Cell> {
  const cells: Record<string, Cell> = {};
  for (const k of Object.values(COLUMN_KEYS)) cells[k] = "";
  for (const a of accountCols) cells[a.key] = "";
  return cells;
}
