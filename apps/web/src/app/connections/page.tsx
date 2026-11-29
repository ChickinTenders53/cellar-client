import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { ConnectFirstBank } from "@/components/connect-first-bank";
import { ConnectionsManager } from "@/components/connections-manager";
import { Button } from "@/components/ui/button";
import { apiGet, getSession, type Connection } from "@/lib/server-api";

export const metadata = { title: "Connections - Cellar" };

export default async function ConnectionsPage() {
  if (!(await getSession())) redirect("/login");
  const res = await apiGet<{ connections: Connection[] }>("/v1/connections");
  return (
    <>
      <PageHeader
        title="Connections"
        description="Banks you have connected to Cellar."
        action={
          <Button asChild>
            <a href="/connect">Add connection</a>
          </Button>
        }
      />
      {!res.ok ? (
        <p role="alert" className="mt-6 text-sm text-destructive">
          We couldn&apos;t load your connections. Refresh the page to try again.
        </p>
      ) : res.data.connections.length === 0 ? (
        <ConnectFirstBank />
      ) : (
        <ConnectionsManager connections={res.data.connections} />
      )}
    </>
  );
}
