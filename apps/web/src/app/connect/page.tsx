import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { BankExplainer } from "@/components/bank-explainer";
import { ConnectPicker } from "@/components/connect-picker";
import { getSession } from "@/lib/server-api";

export const metadata = { title: "Connect a bank - Cellar" };

export default async function ConnectPage() {
  if (!(await getSession())) redirect("/login");
  return (
    <>
      <PageHeader title="Connect a bank" />
      <BankExplainer />
      <ConnectPicker />
    </>
  );
}
