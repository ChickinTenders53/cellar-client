"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { browserDeps, inspect, type KeyStatus } from "@/lib/keys/flows";
import { keyErrorMessage } from "@/lib/keys/messages";
import { DeviceManager } from "./device-manager";
import { FirstDevice } from "./first-device";
import { NewDevice, PendingApproval } from "./new-device";

/** The key screen: works out where this browser stands (setup, ask for approval, waiting, unlocked) and shows that. */
export function KeysManager() {
  const deps = useMemo(() => browserDeps(), []);
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await inspect(deps);
      setStatus(s);
      setError(null);
    } catch (e) {
      if ((e as { status?: number }).status === 401) return window.location.assign("/login");
      setError(keyErrorMessage(e));
    }
  }, [deps]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // An unlocked device sees approval requests as they arrive.
  const unlocked = status?.kind === "unlocked";
  useEffect(() => {
    if (!unlocked) return;
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [unlocked, refresh]);

  if (error && !status) {
    return (
      <p role="alert" className="mt-6 text-sm text-destructive">
        {error}
      </p>
    );
  }
  if (!status) {
    return (
      <p role="status" className="mt-6 text-sm text-muted-foreground">
        Checking this browser&apos;s key…
      </p>
    );
  }

  switch (status.kind) {
    case "no_key":
      return <FirstDevice deps={deps} state={status.state} onDone={refresh} />;
    case "needs_enrolment":
      return (
        <NewDevice
          deps={deps}
          state={status.state}
          onDone={refresh}
          onReset={() => void refresh()}
        />
      );
    case "pending":
      return <PendingApproval deps={deps} state={status.state} deviceId={status.deviceId} expiresAt={status.expiresAt} safetyCode={status.safetyCode} onChange={refresh} />;
    case "unlocked":
      return <DeviceManager deps={deps} status={status} onChange={refresh} />;
  }
}
