import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { DeleteAccountForm } from "@/components/delete-account-form";
import { SpreadsheetTokens } from "@/components/spreadsheet-tokens";
import { apiGet, getSession, type SpreadsheetToken } from "@/lib/server-api";

export const metadata = { title: "Settings - Cellar" };

export default async function SettingsPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  const tokens = await apiGet<{ tokens: SpreadsheetToken[] }>("/v1/spreadsheet-tokens");
  return (
    <>
      <PageHeader title="Settings" description={`Signed in as ${session.email}.`} />
      <section className="mt-10" aria-labelledby="sheets-h">
        <h2 id="sheets-h" className="text-xl font-medium">
          Spreadsheet connections
        </h2>
        {tokens.ok ? (
          <SpreadsheetTokens tokens={tokens.data.tokens} />
        ) : (
          <p role="alert" className="mt-2 text-sm text-destructive">
            We couldn&apos;t load your spreadsheet tokens just now. Refresh the page to try again.
          </p>
        )}
      </section>
      <section className="mt-10 rounded-lg border border-destructive/40 p-6" aria-labelledby="delete-h">
        <h2 id="delete-h" className="text-xl font-medium">
          Delete your account
        </h2>
        <DeleteAccountForm />
      </section>
    </>
  );
}
