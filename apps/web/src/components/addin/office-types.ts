// `Office` is injected by the Office.js script the page loads (SECURITY.md §20.5).
import type { OfficeLike } from "@pane/excel-addin";

declare global {
  interface Window {
    Office?: OfficeLike & { onReady(cb: (info: { host?: unknown }) => void): Promise<unknown>; context: OfficeLike["context"] & { ui: { messageParent(message: string, options?: { targetOrigin: string }): void } } };
    Excel?: { run<T>(cb: (ctx: any) => Promise<T>): Promise<T>; run<T>(options: Record<string, unknown>, cb: (ctx: any) => Promise<T>): Promise<T> };
  }
}
/** Office.js is a plain script tag that may still be loading when React mounts (client navigation). */
export async function waitForOffice(timeoutMs = 8000): Promise<NonNullable<Window["Office"]> | null> {
  const start = Date.now();
  while (!window.Office) {
    if (Date.now() - start > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
  return window.Office;
}

