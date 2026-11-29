import { BankExplainer } from "@/components/bank-explainer";
import { Button } from "@/components/ui/button";

/** The one "no banks yet" panel, used by /accounts and /connections. */
export function ConnectFirstBank() {
  return (
    <section className="mt-6 rounded-lg border border-border bg-card p-6" data-testid="onboarding">
      <h2 className="text-xl font-medium">Connect your first bank</h2>
      <p className="mt-2 text-sm text-muted-foreground">Here&apos;s what happens next.</p>
      <BankExplainer />
      <Button asChild className="mt-6">
        <a href="/connect">Connect a bank</a>
      </Button>
    </section>
  );
}
