import type { Metadata } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import "@fontsource-variable/inter";
import "./globals.css";
import { SiteHeader } from "@/components/site-header";

export const metadata: Metadata = {
  title: "Cellar - Your money, in your spreadsheet",
  description: "Your bank accounts, balances and transactions, in your spreadsheet.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Opt every page into per-request rendering: the CSP nonce (src/proxy.ts) is
  // different on each request, so nothing may be prerendered with a stale one.
  await connection();
  // The Excel add-in pages sit in a narrow task pane or pop-up: no site chrome (set by src/proxy.ts).
  const bare = (await headers()).get("x-pathname")?.startsWith("/addin/") ?? false;
  if (bare) {
    return (
      <html lang="en">
        <body className="min-h-screen antialiased">
          <main id="main" className="px-4 py-4">
            {children}
          </main>
        </body>
      </html>
    );
  }
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
        >
          Skip to content
        </a>
        <SiteHeader />
        <main id="main" className="mx-auto max-w-4xl px-6 py-10">
          {children}
        </main>
      </body>
    </html>
  );
}
