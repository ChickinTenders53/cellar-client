import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { ConnectFirstBank } from "@/components/connect-first-bank";
import { BalanceHistory } from "@/components/records/balance-history";
import { SealedAccountsTable } from "@/components/keys/sealed-accounts-table";
import { SyncStatus } from "@/components/sync-status";
import { StatusBadge } from "@/components/status-badge";
import { formatDateTime } from "@/lib/format";
import { apiGet, getSession, type Account, type Connection } from "@/lib/server-api";
import { linkErrorMessage } from "../../link-error";

export const metadata = { title: "Accounts - Cellar" };

export default async function AccountsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await getSession())) redirect("/login");
  const params = await searchParams;
  const failed = params.linked === "error";
  const justLinked = params.linked === "success";
  const msg = failed ? linkErrorMessage(params.kind) : undefined;
  const [connections, accounts] = await Promise.all([
    apiGet<{ connections: Connection[] }>("/v1/connections"),
    apiGet<{ accounts: Account[] }>("/v1/accounts"),
  ]);

  return (
    <>
      <PageHeader title="Accounts" />
      {msg && (
        <section
          className="mt-6 rounded-lg border border-border bg-card p-5"
          role={msg.tone === "error" ? "alert" : "status"}
          data-tone={msg.tone}
        >
          <h2 className="text-lg font-medium">{msg.title}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{msg.body}</p>
          <p className="mt-3 text-sm">
            <a href="/connect" className="text-primary underline underline-offset-4">
              Try again
            </a>
          </p>
        </section>
      )}
      {justLinked && <SyncStatus />}
      {!connections.ok ? (
        <p role="alert" className="mt-6 text-sm text-destructive">
          We couldn&apos;t load your connections. Refresh the page to try again.
        </p>
      ) : connections.data.connections.length === 0 ? (
        !justLinked && (
        <ConnectFirstBank />
        )
      ) : (
        <ul className="mt-6 space-y-3" aria-label="Connected banks">
          {connections.data.connections.map((c) => (
            <li key={c.id} className="rounded-lg border border-border bg-card p-4">
              <span className="font-medium">{c.institution_name}</span>
              <span className="ml-3">
                <StatusBadge status={c.status} syncing={c.status === "active" && !c.last_synced_at} />
              </span>
              <span className="ml-3 text-sm text-muted-foreground">
                {c.last_synced_at ? `Last synced ${formatDateTime(c.last_synced_at)}` : "Importing your history…"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {connections.ok && connections.data.connections.length > 0 && (
        <>
          <p className="mt-3 text-sm">
            <a href="/connections" className="text-primary underline underline-offset-4">
              Manage connections
            </a>
          </p>
          <h2 className="mt-10 text-xl font-medium">Linked accounts</h2>
          {!accounts.ok ? (
            <p role="alert" className="mt-3 text-sm text-destructive">
              We couldn&apos;t load your accounts. Refresh the page to try again.
            </p>
          ) : accounts.data.accounts.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground" data-testid="no-accounts">
              No accounts yet. They appear here once your first import finishes.
            </p>
          ) : (
            <SealedAccountsTable accounts={accounts.data.accounts} connections={connections.data.connections} />
          )}
          {accounts.ok && accounts.data.accounts.length > 0 && <BalanceHistory />}
        </>
      )}
    </>
  );
}
