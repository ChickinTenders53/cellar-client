import { connectionStatusLabel } from "@/lib/connection-messages";
import { cn } from "@/lib/utils";

type Tone = "ok" | "busy" | "attention" | "ended";

const TONE: Record<string, Tone> = {
  active: "ok",
  pending: "busy",
  consent_expired: "attention",
  error: "attention",
  revoked: "ended",
};

const CLASSES: Record<Tone, string> = {
  ok: "border-border text-foreground",
  busy: "border-border text-muted-foreground",
  attention: "border-destructive text-destructive",
  ended: "border-border text-muted-foreground",
};

/** Connection status as text (never colour alone), shared by /accounts and /connections. */
export function StatusBadge({ status, syncing = false }: { status: string; syncing?: boolean }) {
  const tone: Tone = syncing ? "busy" : (TONE[status] ?? "ended");
  const label = syncing ? "Importing" : connectionStatusLabel(status);
  return (
    <span data-tone={tone} className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium", CLASSES[tone])}>
      {label}
    </span>
  );
}
