// The workbook's one Pane setting that Office keeps for us: whether the add-in loads when the workbook opens
// (`Office.addin.setStartupBehavior`, SharedRuntime 1.1). It holds no data and no secret, and nothing else is stored.
import type { OfficeLike } from "@pane/excel-addin";
import type { StartupBehavior } from "./auto-fill.ts";

type Host = Pick<OfficeLike, "addin" | "StartupBehavior">;

/** `none` when the host cannot say (no SharedRuntime), so the automatic path stays off. */
export async function readStartupBehavior(office: Host): Promise<StartupBehavior> {
  try {
    if (!office.addin || !office.StartupBehavior) return "none";
    return (await office.addin.getStartupBehavior()) === office.StartupBehavior.load ? "load" : "none";
  } catch {
    return "none";
  }
}

export function supportsStartupBehavior(office: Host): boolean {
  return Boolean(office.addin && office.StartupBehavior);
}

/** Returns whether the host accepted the change. Never throws: the pane keeps working without it. */
export async function writeStartupBehavior(office: Host, on: boolean): Promise<boolean> {
  try {
    if (!office.addin || !office.StartupBehavior) return false;
    await office.addin.setStartupBehavior(on ? office.StartupBehavior.load : office.StartupBehavior.none);
    return true;
  } catch {
    return false;
  }
}

const DAY_MS = 86_400_000;
/** The pane warns from this long before the sign-in's fixed expiry (Board choice B, PRI-1720). */
export const EXPIRY_WARNING_DAYS = 7;

/** The warning line, or null when there is no need yet. `nowMs` is passed in so no test depends on the clock. */
export function expiryWarning(expiresAt: string, nowMs: number): string | null {
  const left = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(left) || left > EXPIRY_WARNING_DAYS * DAY_MS) return null;
  const days = Math.max(0, Math.ceil(left / DAY_MS));
  return `Your Cellar sign-in ends ${days === 0 ? "today" : days === 1 ? "in 1 day" : `in ${days} days`}. Log out from the menu and sign in again before then to keep automatic fill working.`;
}
