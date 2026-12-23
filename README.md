# Cellar client

This is the source of the code that holds a Cellar user's encryption key: the
encryption library, the web app, the Excel add-in and the LibreOffice
extension. Cellar is a personal finance aggregator that stores each user's
financial records sealed to a key that only the user's devices hold. This
repository is exported from our private monorepo at each release, so it has
one commit per release (`EXPORT.json` names the monorepo commit it came from).

Cellar is pre-launch. It has no users and handles sandbox data only.

## What's here

| Path | What it is |
|---|---|
| `packages/seal` | Seals a record to a public key (`crypto_box_seal`). It has no function that opens anything. The server uses it to seal what it syncs, and the web app uses it to seal user edits. |
| `packages/unseal` | Opens sealed records on the device. The key model: device keys, device grants, the recovery code and the safety code. Test vectors. |
| `packages/categorize` | Rule-based categorization, run on the device over opened records. No machine learning. |
| `packages/export-format` | The column format the spreadsheet clients write. |
| `packages/shared-types` | Types shared by the web app and the packages. |
| `apps/web` | The Next.js web app, all of it. Every script served on the web app's origin can reach the device key stored there, so publishing only the key pages would leave most of that code unread. |
| `apps/excel-addin` | The Excel task pane's logic and its manifest (its pages are served by `apps/web`). |
| `apps/libreoffice-ext` | The LibreOffice Calc extension (`.oxt`), in Python, with a vendored libsodium. |

## What's not here

The server stays closed: the API, the bank sync worker, the server-side key
vault, the database schema and its row-level security, the bank-provider
integration, the operator tooling and our infrastructure. So does the Google
Sheets add-on, which holds no key. `apps/web` reaches the server only over HTTP.

## What publishing this proves, and what it doesn't

Published source shows what **this** code does with your key. It does not show
that the code we **serve** you is this code.

- **The LibreOffice extension** is installed once, and it doesn't load code
  from us when it runs. Its `.oxt` build is byte-for-byte reproducible, so you
  can rebuild it from this source and compare it with the file you installed.
  This is the one client you can fully check against the source. See
  [VERIFY-OXT.md](VERIFY-OXT.md).
- **The web app and the Excel add-in** are served by us on every load. Nothing
  in this repository lets you check that a page you loaded was built from this
  source. Someone who took over our servers, or compelled us, could serve a
  modified build that reads your key, to one person on one load, and nobody
  would notice. No browser feature today pins the code an origin serves. We
  plan to publish reproducible web builds and a signed list of their file
  hashes, so that a page load can be checked by hand, but that isn't built.
  Even then, a modified build served on a load nobody checked would not be
  caught.
- **The Excel add-in also runs Microsoft's Office.js**, loaded from
  Microsoft's CDN, in the same page as your key. We can't pin it or check it.
- **The server is not covered at all.** It fetches your new transactions from
  your bank and holds them in memory, usually for seconds, before sealing them
  to your key, and it holds the token that lets it fetch from your bank. Its
  code is closed, and publishing the client doesn't change that.
- **The sealing format gives no integrity against the server.** The server
  seals, so it could forge, drop or replay a sealed row, and a client can't
  tell.

[SECURITY.md](SECURITY.md) has the full claim, its four caveats, and what we
don't claim.

## Build and test

You need Node 24.7 or later, pnpm 12.10 (`corepack enable`), and for the
LibreOffice extension, Python 3 and `openssl`.

```sh
pnpm install --frozen-lockfile
pnpm -r --filter './packages/*' build   # @pane/unseal resolves @pane/seal through its dist/
pnpm typecheck
pnpm test
```

- **Web app:** `API_ORIGIN=http://127.0.0.1:3005 pnpm --filter @pane/web build`.
  The API origin is baked into the build's rewrites, so `next build` refuses
  to run without it. Without a Cellar API behind it, the app builds and its
  unit tests run, but sign-in and data pages have nothing to talk to.
- **Excel add-in manifest:** `pnpm --filter @pane/excel-addin build`.
- **LibreOffice extension:** `pnpm --filter @pane/libreoffice-ext build`
  writes `apps/libreoffice-ext/dist/*.oxt` and its `.sha256`.

## Contributing

Issues are open. We take pull requests as patches: a maintainer re-applies
yours in the private monorepo, where it goes through the same review and tests
as our own changes, and it reaches this repository with the next release.
This repository has one commit per release, so your change won't appear as a
commit of its own here; the release notes credit you.

Every commit must carry a Developer Certificate of Origin sign-off
(<https://developercertificate.org>): commit with `git commit -s`. By signing
off you certify that you wrote the patch or have the right to submit it under
the Apache License 2.0.

Please don't report security issues in a public issue. See
[SECURITY.md](SECURITY.md#reporting-a-vulnerability).

## Licence

Apache License 2.0; see [LICENSE](LICENSE). Some vendored files keep their
own licences; see [NOTICE](NOTICE). The licence doesn't grant the names
"Cellar" or "Pane" or our logo: a modified build must not be presented as
Cellar.
