import { headers } from "next/headers";
import { Button } from "@/components/ui/button";
import { LogoutButton } from "@/components/logout-button";
import { getSession } from "@/lib/server-api";

const NAV = [
  { href: "/accounts", label: "Accounts" },
  { href: "/transactions", label: "Transactions" },
  { href: "/connections", label: "Connections" },
  { href: "/keys", label: "Encryption key" },
  { href: "/settings", label: "Settings" },
];

export async function SiteHeader() {
  const session = await getSession();
  const path = (await headers()).get("x-pathname") ?? "";
  return (
    <header className="border-b border-border">
      <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-3">
        <div className="flex min-w-0 items-center gap-6 sm:gap-8">
          <a href="/" className="text-lg font-semibold tracking-tight">
            Cellar
          </a>
          {session && (
            <nav aria-label="Main" className="min-w-0 overflow-x-auto">
              <ul className="flex items-center gap-4 whitespace-nowrap text-sm">
                {NAV.map((item) => (
                  <li key={item.href}>
                    {/* A plain anchor, not <Link>: the CSP is per document, and the data pages (/accounts, /keys)
                        carry 'wasm-unsafe-eval' that the other pages must not. Crossing needs a real navigation. */}
                    <a
                      href={item.href}
                      aria-current={path === item.href ? "page" : undefined}
                      className="rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-[current=page]:font-medium aria-[current=page]:text-foreground aria-[current=page]:underline aria-[current=page]:underline-offset-4"
                    >
                      {item.label}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
        <div data-slot="auth" className="flex items-center gap-3">
          {session ? (
            <>
              <span className="hidden text-sm text-muted-foreground sm:inline" data-testid="session-email">
                {session.email}
              </span>
              <LogoutButton />
            </>
          ) : (
            <Button asChild variant="outline" size="sm">
              <a href="/login">Sign in</a>
            </Button>
          )}
        </div>
      </div>
    </header>
  );
}
