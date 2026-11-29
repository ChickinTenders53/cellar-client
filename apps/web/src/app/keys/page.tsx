import { redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { KeysManager } from "@/components/keys/keys-manager";
import { getSession } from "@/lib/server-api";

export const metadata = { title: "Encryption key - Cellar" };

// A data page: it opens sealed records, so the CSP adds 'wasm-unsafe-eval' here (src/security-headers.ts, T-SEAL-14).
export default async function KeysPage() {
  if (!(await getSession())) redirect("/login");
  return (
    <>
      <PageHeader
        title="Encryption key"
        description={
          <>
            Your accounts and transactions are sealed to a key that only your devices hold.{" "}
            <a href="/privacy" className="underline underline-offset-4">What this protects, and what it doesn&apos;t</a>
          </>
        }
      />
      <KeysManager />
    </>
  );
}
