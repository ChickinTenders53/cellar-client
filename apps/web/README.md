# @pane/web

Next.js 16 (App Router, React 19), Tailwind v4, shadcn/ui (Radix). Fonts are self-hosted
(`@fontsource-variable/inter`); the app makes no third-party runtime requests.

## Single origin

The browser loads the app and calls `/v1/*` on the **same host**. `next.config.js` rewrites
`/v1/*` to `API_ORIGIN` (default `http://127.0.0.1:3005`, the API's `PORT` in `.env.example`)
server-side, so `Origin` and `Sec-Fetch-Site` stay same-origin and the API's CSRF check passes
unmodified. There is no CORS anywhere and none may be added.

- `API_ORIGIN` is read when `next dev` / `next build` starts; rewrites are baked in at build time.
  `next build` fails if it is unset (PRI-627); `next dev` falls back to the default. Setting it only
  for `next start` does not change the rewrites. Through `pnpm build` (turbo) it is passed through and
  part of the cache key, so a build for one origin is never replayed for another.
- The API's `APP_ORIGIN` must equal the exact origin the browser uses for the web app
  (e.g. `http://localhost:3000` under `pnpm dev`), byte for byte.

### Caddy equivalent

When Caddy fronts both (homelab / production), it does the same job and the Next rewrite is unused:

```caddyfile
pane.example.ts.net {
	handle /v1/* {
		reverse_proxy 127.0.0.1:3005
	}
	handle {
		reverse_proxy 127.0.0.1:3000
	}
}
```

Caddy must not rewrite or strip `Origin`, and must not add `Access-Control-*` headers. Caddy
passes the web app's security headers through; do not override them there.

## Security headers

`src/proxy.ts` (Next 16's `middleware`) runs on every request and sets, from
`src/security-headers.ts`: a per-request-nonce CSP (`script-src 'self' 'nonce-…' 'strict-dynamic'`,
`object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `connect-src 'self'`), HSTS
(no `preload`), `nosniff`, `Referrer-Policy: no-referrer`, a minimal `Permissions-Policy`,
`X-Frame-Options: DENY`, COOP `same-origin`, with three exceptions for the Excel add-in
(`src/security-headers.ts` is the authority):

- `/addin/excel/taskpane*` sends `frame-ancestors` for the Office hosts and no `X-Frame-Options`: Office on the web frames the task pane.
- `/addin/excel/connect` sends COOP `unsafe-none`: Office opens the dialog with `window.open`, and `same-origin` would drop the opener `messageParent` needs.
- `/login?next=/addin/excel/connect` sends COOP `unsafe-none` for the same reason (the dialog passes through login); plain `/login` stays `same-origin`.

- `/accounts` and `/keys` (the data pages, `DATA_PATHS` in `src/security-headers.ts`) add `'wasm-unsafe-eval'`
  to `script-src`: libsodium is WebAssembly-only and Chromium and WebKit refuse to compile it without the
  keyword. It permits WebAssembly compilation, not `eval()`. It is added per surface and never to `/login`
  or `/settings` (T-SEAL-14). CSP is per document, so links and redirects between surfaces are real
  navigations (plain `<a>`, `window.location.assign`), never `<Link>` or `router.push`.
- `style-src` includes `'unsafe-inline'` **only** because Radix/shadcn set inline `style`
  attributes at runtime. Scripts never get `unsafe-inline`; `unsafe-eval` is added in `next dev` only.
- The root layout awaits `connection()` so every page renders per request (a prerendered page
  would carry a stale nonce).

## Encryption key (user-held keys, PRI-675)

`/keys` runs the key flows of `docs`' user-key-design: create the first device's key (the recovery code is
shown and confirmed before anything is uploaded), approve a new device by comparing an 8-word safety code,
restore with the 12-word recovery code, regenerate the code, and start fresh. The code is in `src/lib/keys/`
(`flows.ts` is the orchestration; `device-store.ts` keeps this browser's device key AES-GCM-wrapped under a
non-extractable WebCrypto key in IndexedDB). Only `"use client"` modules import `@pane/unseal`
(T-SEAL-1). `/accounts` opens each account's sealed record in the browser. `e2e/keys-server.mjs` is an
in-memory stand-in for the key routes of `apps/api`; the flow tests and the Playwright suite run against it.

## Scripts

- `pnpm dev` / `pnpm build` / `pnpm start`
- `pnpm test`: unit tests (`node:test`)
- `pnpm e2e`: Playwright smoke test against a production build and a stub API
  (`pnpm exec playwright install chromium` once). Set `E2E_PORT` if 3187/3188 are taken.

## Transactions and balances (PRI-789)

`/transactions` reads `GET /v1/sealed` (session cookie, same origin), opens each row in the browser with the key this device holds, applies the user's category rules (`@pane/categorize`) and filters locally. The record cache (`src/lib/records/cache.ts`) is in-memory only: nothing opened is written to web storage, IndexedDB, a cookie or a URL, and a reload or sign-out empties it. It reads by `seq`, so a refresh fetches only newer rows, and reloads fully when forced or older than five minutes.

Not built yet: balance history, per-account filter and pending/posted (PRI-810, after the frame metadata in PRI-806), and category writes (PRI-811).
