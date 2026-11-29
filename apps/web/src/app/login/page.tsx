import { redirect } from "next/navigation";
import { LoginForm } from "@/components/login-form";
import { getSession } from "@/lib/server-api";
import { safeNext } from "@/lib/safe-next";

export const metadata = { title: "Sign in - Cellar" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = safeNext((await searchParams).next);
  if (await getSession()) redirect(next ?? "/accounts");
  return (
    <div className="mx-auto max-w-sm">
      <h1 className="text-3xl font-semibold tracking-tight">Sign in</h1>
      <p className="mt-2 text-sm text-muted-foreground">Use the email and password for your Cellar account.</p>
      <LoginForm next={next ?? "/accounts"} />
    </div>
  );
}
