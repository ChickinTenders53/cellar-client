import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { TransactionsView } from "@/components/records/transactions-view";
import { getSession } from "@/lib/server-api";

export const metadata = { title: "Transactions - Cellar" };

// A data page: it opens sealed records, so the CSP adds 'wasm-unsafe-eval' here (src/security-headers.ts, T-SEAL-14).
export default async function TransactionsPage() {
  if (!(await getSession())) redirect("/login");
  return (
    <>
      <PageHeader title="Transactions" description="Opened and searched in this browser. The search never leaves it." />
      <TransactionsView />
    </>
  );
}
