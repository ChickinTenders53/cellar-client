import { redirect } from "next/navigation";
import { getSession } from "@/lib/server-api";
import { ConnectDialog } from "@/components/addin/connect-dialog";
import { OfficeScript } from "@/components/addin/office-script";

export const metadata = { title: "Connect Excel - Cellar" };

// Opened by the task pane as a top-level Office dialog, so the session cookie is first-party here
// (SECURITY.md §20.4). Never framed: the default frame-ancestors 'none' applies.
export default async function ConnectPage() {
  if (!(await getSession())) redirect("/login?next=/addin/excel/connect");
  return (
    <>
      <OfficeScript />
      <ConnectDialog />
    </>
  );
}
