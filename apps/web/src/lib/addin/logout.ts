// Log out / disconnect this sheet (PRI-1594). Fails secure: the local credential and keys are cleared whether or not
// the revoke reaches the server, and one local step failing never skips the others. The server side is the existing
// `POST /export/v1/token/revoke`; a token the server never heard about expires on its own, and says so below.

export interface LogoutSteps {
  /** `POST /export/v1/token/revoke` with the stored token. May reject (network down, server error). */
  revoke(): Promise<void>;
  /** The spreadsheet token in localStorage. */
  clearToken(): void;
  /** This pane's device key(s) in IndexedDB. */
  forgetDevices(): Promise<void>;
  /** Everything held in memory for the session: opened keys, the account list, read cursors and the like. */
  clearSession(): void;
}

export interface LogoutResult {
  /** The server confirmed the revoke was sent. False means the token may stay valid server-side until it expires. */
  revoked: boolean;
  /** Every local step ran without error. False means something may remain on this device. */
  cleared: boolean;
}

export async function logout(steps: LogoutSteps): Promise<LogoutResult> {
  let revoked = true;
  try {
    await steps.revoke();
  } catch {
    revoked = false;
  }
  let cleared = true;
  const attempt = async (f: () => void | Promise<void>) => {
    try {
      await f();
    } catch {
      cleared = false;
    }
  };
  await attempt(steps.clearToken);
  await attempt(steps.forgetDevices);
  await attempt(steps.clearSession);
  return { revoked, cleared };
}

export function logoutNotice(r: LogoutResult): string {
  const base = "Data already in the workbook stays there.";
  if (r.revoked && r.cleared) return `Signed out. This connection no longer works. ${base}`;
  if (!r.revoked && r.cleared) return `Signed out on this device, but Cellar could not be reached to cancel the connection. Cancel it under Settings in Cellar, or it ends by itself when it expires. ${base}`;
  return `Sign-out did not finish clearing this device. Close the task pane and sign out again. ${base}`;
}
