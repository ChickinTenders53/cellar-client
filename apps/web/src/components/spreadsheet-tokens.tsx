"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDateTime } from "@/lib/format";
import type { SpreadsheetToken } from "@/lib/server-api";
import {
  clientLabel,
  FILE_COPY_NOTE,
  LIBREOFFICE_STORE_NOTE,
  PAIRING_CODE_NOTE,
  pairFailureFrom,
  pairFailureMessage,
  POWER_QUERY_TOKEN_NOTE,
  revokeFailureFrom,
  revokeFailureMessage,
  TOKEN_SCOPE_NOTE,
  type PairClient,
  type PairFailure,
  type RevokeFailure,
} from "@/lib/spreadsheet-messages";

async function errorCode(res: Response): Promise<string | undefined> {
  try {
    return ((await res.json()) as { error?: string }).error;
  } catch {
    return undefined;
  }
}

function postJson(url: string, body: unknown) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body) });
}

// The token and the pairing code live in component state only: never in storage, a URL or a log.
type Reveal = { kind: "token"; value: string; expiresAt: string } | { kind: "code"; client: PairClient; value: string };

export function SpreadsheetTokens({ tokens }: { tokens: SpreadsheetToken[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<PairClient | null>(null);
  const [failure, setFailure] = useState<PairFailure | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);

  async function pair(client: PairClient) {
    setBusy(client);
    setFailure(null);
    setReveal(null);
    try {
      const issued = await postJson("/v1/spreadsheet-tokens/pairing-codes", { client });
      if (!issued.ok) {
        const kind = pairFailureFrom(issued.status, await errorCode(issued));
        if (kind === "signed_out") return window.location.assign("/login");
        return setFailure(kind);
      }
      const { code } = (await issued.json()) as { code: string };
      if (client !== "powerquery") return setReveal({ kind: "code", client, value: code });
      // Power Query cannot exchange a code, so the browser does it and shows the token once (§20.4).
      const exchanged = await postJson("/export/v1/pair", { code });
      if (!exchanged.ok) return setFailure(pairFailureFrom(exchanged.status, await errorCode(exchanged)));
      const { token, expiresAt } = (await exchanged.json()) as { token: string; expiresAt: string };
      setReveal({ kind: "token", value: token, expiresAt });
      router.refresh();
    } catch {
      setFailure("network");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <p className="mt-2 text-sm text-muted-foreground">{TOKEN_SCOPE_NOTE}</p>
      <p className="mt-2 text-sm text-muted-foreground">{FILE_COPY_NOTE}</p>

      <h3 className="mt-6 text-lg font-medium">Active tokens</h3>
      <TokenList tokens={tokens} />

      <h3 className="mt-8 text-lg font-medium">Connect a spreadsheet</h3>
      <p className="mt-1 text-sm text-muted-foreground">Excel is the main way to use Cellar. The Excel add-in (Excel on the web and Windows desktop) connects itself from inside Excel, so it needs nothing here. The others start here.</p>
      <div className="mt-4 grid gap-4 md:grid-cols-3">
        <ClientPanel title="Power Query" detail="Excel 2016, 2019, 2021 and 2024 on Windows." tag="On hold" action="Create token" busy={busy === "powerquery"} disabled={busy !== null} onClick={() => pair("powerquery")} />
        <ClientPanel title="Google Sheets" tag="On hold" detail="Paste the pairing code into the add-on's sidebar." action="Show pairing code" busy={busy === "sheets"} disabled={busy !== null} onClick={() => pair("sheets")} />
        <ClientPanel title="LibreOffice" tag="Testing" detail="Paste the pairing code into the extension's setup dialog." action="Show pairing code" busy={busy === "libreoffice"} disabled={busy !== null} onClick={() => pair("libreoffice")} />
      </div>

      {failure && (
        <p role="alert" className="mt-4 text-sm text-destructive">
          {pairFailureMessage(failure)}
        </p>
      )}
      {reveal && <RevealPanel reveal={reveal} origin={origin} onDone={() => setReveal(null)} />}
    </>
  );
}

function ClientPanel(props: { title: string; tag?: string; detail: string; action: string; busy: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <p className="flex items-center gap-2 font-medium">
        {props.title}
        {props.tag && <span className="rounded-full border border-border px-2 py-0.5 text-xs font-normal text-muted-foreground">{props.tag}</span>}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">{props.detail}</p>
      <Button className="mt-3" size="sm" variant="outline" onClick={props.onClick} disabled={props.disabled}>
        {props.busy ? "Working…" : props.action}
      </Button>
    </div>
  );
}

function RevealPanel({ reveal, origin, onDone }: { reveal: Reveal; origin: string; onDone: () => void }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(reveal.value);
      setCopied("yes");
    } catch {
      setCopied("no");
    }
  }
  const isToken = reveal.kind === "token";
  const heading = isToken ? "Your Power Query token" : `Your ${clientLabel(reveal.client)} pairing code`;
  return (
    <section className="mt-6 rounded-lg border border-border bg-card p-4" aria-labelledby="reveal-h" data-testid="reveal">
      <h3 id="reveal-h" className="text-lg font-medium">
        {heading}
      </h3>
      <p className="mt-1 text-sm text-muted-foreground">{isToken ? POWER_QUERY_TOKEN_NOTE : PAIRING_CODE_NOTE}</p>
      <div className="mt-3 flex max-w-xl gap-2">
        <Label htmlFor="reveal-value" className="sr-only">
          {heading}
        </Label>
        <Input id="reveal-value" readOnly value={reveal.value} autoComplete="off" spellCheck={false} className="font-mono" onFocus={(e) => e.currentTarget.select()} />
        <Button type="button" variant="outline" onClick={copy}>
          Copy
        </Button>
      </div>
      <p role="status" className="mt-2 text-sm text-muted-foreground">
        {copied === "yes" && "Copied."}
        {copied === "no" && "Couldn't copy automatically. Select the text and copy it yourself."}
        {isToken && copied === null && `Expires ${formatDateTime(reveal.expiresAt)}.`}
      </p>
      {reveal.kind === "code" && reveal.client === "libreoffice" && <p className="mt-2 text-sm text-muted-foreground">{LIBREOFFICE_STORE_NOTE}</p>}
      {isToken && <PowerQuerySteps origin={origin} />}
      <Button className="mt-4" variant="ghost" onClick={onDone}>
        {isToken ? "I've copied it, hide it" : "Hide"}
      </Button>
    </section>
  );
}

function PowerQuerySteps({ origin }: { origin: string }) {
  return (
    <div className="mt-4 border-t border-border pt-4 text-sm">
      <p>
        <a className="underline" href="/downloads/cellar-power-query.xlsx" download>
          Download the Power Query template
        </a>{" "}
        (Excel 2016, 2019, 2021 or 2024 on Windows). It holds no token and no data.
      </p>
      <ol className="mt-3 list-decimal space-y-1 pl-5">
        <li>
          Open the template. In Excel choose Data → Get Data → Launch Power Query Editor, select <code>CellarOrigin</code>, and set Current Value to{" "}
          <code data-testid="pane-origin">{origin || "your Cellar address"}</code>.
        </li>
        <li>Choose Data → Refresh All.</li>
        <li>
          When Excel asks for credentials, choose <strong>Basic</strong>: any user name, and the token above as the password. Don&apos;t choose Web API.
        </li>
        <li>
          When Excel asks about data privacy for that address, choose <strong>Private</strong>.
        </li>
      </ol>
      <p className="mt-3 text-muted-foreground">Excel keeps the token in your Windows profile for that address, not in the workbook. Refresh again later with Data → Refresh All.</p>
    </div>
  );
}

function TokenList({ tokens }: { tokens: SpreadsheetToken[] }) {
  if (tokens.length === 0) {
    return <p className="mt-2 text-sm text-muted-foreground">No spreadsheet is connected. Nothing can read your data through a spreadsheet token.</p>;
  }
  return (
    <ul className="mt-3 space-y-3" aria-label="Active spreadsheet tokens">
      {tokens.map((t) => (
        <TokenRow key={t.id} token={t} />
      ))}
    </ul>
  );
}

function TokenRow({ token: t }: { token: SpreadsheetToken }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<RevokeFailure | null>(null);

  async function revoke() {
    setPending(true);
    setFailure(null);
    try {
      const res = await postJson("/v1/spreadsheet-tokens/revoke", { tokenId: t.id });
      if (res.ok) return router.refresh();
      const kind = revokeFailureFrom(res.status);
      if (kind === "signed_out") return window.location.assign("/login");
      setFailure(kind);
    } catch {
      setFailure("network");
    } finally {
      setPending(false);
    }
  }

  return (
    <li className="rounded-lg border border-border bg-card p-4" data-testid="spreadsheet-token">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-medium">
            {clientLabel(t.client)} <span className="font-mono text-sm text-muted-foreground">{t.shortId}</span>
          </p>
          <p className="text-sm text-muted-foreground">
            Created {formatDateTime(t.createdAt)} · Last used {t.lastUsedAt ? formatDateTime(t.lastUsedAt) : "never"} · Expires {formatDateTime(t.expiresAt)}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={revoke} disabled={pending} aria-label={`Revoke ${clientLabel(t.client)} token ${t.shortId}`}>
          {pending ? "Revoking…" : "Revoke"}
        </Button>
      </div>
      {failure && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {revokeFailureMessage(failure)}
        </p>
      )}
    </li>
  );
}
