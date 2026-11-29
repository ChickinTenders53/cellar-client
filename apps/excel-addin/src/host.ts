// The slice of Office.js this add-in uses, typed locally so it can be mocked and so no
// @types package is needed. Office.js itself is loaded by the page from Microsoft's CDN (§20.5).

export interface OfficeRequirements {
  isSetSupported(name: string, minVersion?: string): boolean;
}

export interface DialogLike {
  addEventHandler(type: unknown, handler: (arg: any) => void): void;
  close(): void;
}

export interface OfficeLike {
  context: {
    requirements: OfficeRequirements;
    /** `platform` is "Mac" on Excel for Mac; it picks the device-key store (user-key-design §2.2). */
    diagnostics?: { platform?: unknown };
    ui: {
      displayDialogAsync(
        url: string,
        options: { height: number; width: number; displayInIframe: boolean },
        callback: (result: { status: unknown; value: DialogLike; error?: { code?: number } }) => void,
      ): void;
    };
  };
  /** SharedRuntime 1.1: whether Excel loads this add-in when the workbook opens (per document, from the next open). */
  addin?: { getStartupBehavior(): Promise<unknown>; setStartupBehavior(behavior: unknown): Promise<void> };
  StartupBehavior?: { none: unknown; load: unknown };
  AsyncResultStatus: { Succeeded: unknown };
  EventType: { DialogMessageReceived: unknown; DialogEventReceived: unknown };
}

// ExcelApi 1.4: tables, getItemOrNullObject. DialogApi 1.1: displayDialogAsync. DialogOrigin 1.1:
// messageParent's targetOrigin and DialogMessageReceived's arg.origin, which the pairing flow needs
// (§20.4). Without it the add-in must not pair at all. DialogOrigin is deliberately not in the
// manifest <Requirements>: a manifest requirement hides the add-in instead of showing the message.
export const REQUIRED_SETS: readonly { name: string; version: string }[] = [
  { name: "ExcelApi", version: "1.4" },
  { name: "DialogApi", version: "1.1" },
  { name: "DialogOrigin", version: "1.1" },
];

export type RequirementCheck = { ok: true } | { ok: false; missing: string[]; message: string };

export function checkRequirements(requirements: OfficeRequirements | undefined): RequirementCheck {
  const missing = REQUIRED_SETS.filter(({ name, version }) => {
    try {
      return !requirements?.isSetSupported(name, version);
    } catch {
      return true;
    }
  }).map(({ name, version }) => `${name} ${version}`);
  if (missing.length === 0) return { ok: true };
  return {
    ok: false,
    missing,
    message: `This version of Excel does not support what the Cellar add-in needs (${missing.join(", ")}). Use Excel on the web, Microsoft 365, or Excel 2021 or later, or use the Power Query template instead.`,
  };
}
