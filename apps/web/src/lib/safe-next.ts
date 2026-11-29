// Post-login destinations are a fixed allowlist of relative paths, never a free URL (SECURITY.md §20.4).
const ALLOWED = ["/addin/excel/connect"] as const;

export function safeNext(raw: unknown): string | null {
  return typeof raw === "string" && (ALLOWED as readonly string[]).includes(raw) ? raw : null;
}
