# Security

This file covers the client code in this repository: what we claim about it,
the limits of that claim, how the client's cryptography works, and how to
report a vulnerability. It is drawn from Cellar's full security design
document, which covers the server as well and is not public yet.

## Reporting a vulnerability

Email **security@cellarmoney.com**. We acknowledge reports within 72 hours.
Cellar is run by one person and is pre-launch, so there is no bug bounty and
no formal response-time commitment beyond that acknowledgement. Please don't
open a public issue for a security problem.

## The claim, and its four caveats

This is the one thing we claim about stored data. It never appears without the
four caveats under it.

> Your stored transaction history is sealed to a key that only your devices
> hold. Cellar's servers store it and send it back to you, but they cannot open
> it. Neither can someone who steals our database or backups, our cloud
> provider, or someone who compels us to hand over what we've stored.

> 1. **New data, and the bank token.** To sync with your bank, our servers
>    fetch your new transactions and hold them in memory while the sync runs,
>    usually for seconds, before sealing them to your key. They also hold the
>    token that lets them fetch from your bank. So someone who took over our
>    servers, or compelled us, could capture new transactions as they arrive,
>    and could use that token to download again whatever your bank still
>    provides, up to two years of history, depending on your bank.
>    Disconnecting your bank revokes the token and closes both.
> 2. **The app we serve.** The web app and the Excel add-in are served by
>    Cellar. After its first fill, a workbook fills automatically unless you
>    turn that off: the add-in then loads every time you open that workbook,
>    without a click. Once the add-in has opened your key, it keeps it in
>    memory for as long as the workbook stays open. Someone who took over our
>    servers, or compelled us, could ship a modified version that reads your
>    key the next time it loads, and that exposes what's already stored. The
>    Excel add-in also runs Microsoft's Office.js, a script Microsoft can
>    change at any time, in the same page as your key, so the same is true of
>    Microsoft. A client that doesn't load its code from us or from Microsoft
>    would avoid this. Cellar doesn't offer one yet.
> 3. **Your spreadsheet is yours.** Data you pull into Excel, Google Sheets or
>    LibreOffice is unencrypted in that file. If it's a Google Sheet or a
>    OneDrive workbook, Google or Microsoft can read it.
> 4. **Not quantum-resistant yet.** The key exchange (X25519) is not
>    post-quantum. Someone who copies the sealed data today could open it if a
>    large enough quantum computer is ever built. We'll move to a post-quantum
>    format once audited implementations are available.
>
> Cellar runs on AWS. Amazon sees only sealed data at rest, but it operates the
> machines where sync happens, so point 1 applies to Amazon too.

### What publishing this repository changes about caveat 2

Very little, and we'd rather say so than let the existence of this repository
suggest more.

- You can read what the web app and the Excel add-in do with your key. You
  **cannot** use this repository to check that the copy we served you is this
  code. A modified build served to one person, on one load, would not be
  caught. We publish no hashes of the web build yet, and the web build is not
  yet shown to be reproducible.
- The LibreOffice extension is installed once and doesn't load code from us
  when it runs. Its `.oxt` is byte-for-byte reproducible, so you can rebuild
  it from this source and compare it with the file you installed
  ([VERIFY-OXT.md](VERIFY-OXT.md)). It is the one client for which "check what
  you run against the source" holds. Cellar has no users yet, so we don't yet
  offer it as the way to avoid caveat 2; that's why point 2 still says "Cellar
  doesn't offer one yet". Updates are manual, and installing it is trusting it:
  it runs Python with your privileges.
- None of this touches caveats 1, 3 or 4. The server's code is closed.

## How the client's cryptography works

**Primitives.** libsodium only, no custom cryptography. The web app and the
Excel task pane use `libsodium-wrappers` (WebAssembly). The LibreOffice
extension binds the libsodium 1.0.22 shared library vendored in
`apps/libreoffice-ext/vendor/` through `ctypes` (`sodium.py`), and uses only
`crypto_box_keypair`, `crypto_scalarmult_base`, `crypto_box_seal_open`,
`crypto_generichash`, `sodium_unpad`, `sodium_memcmp` and `sodium_memzero`.

- Sealing: `crypto_box_seal` (X25519 and XSalsa20-Poly1305, with a fresh
  sender key per message), after `sodium_pad` to 64-byte buckets so that a
  ciphertext's length doesn't reveal the length of a description.
- Recovery blob: `crypto_secretbox` under a key from `crypto_pwhash`
  (Argon2id, libsodium's `INTERACTIVE` limits).
- HPKE was considered and not chosen: there is no WebCrypto HPKE, the
  JavaScript implementations aren't audited to libsodium's standard, and the
  Python client would need a second implementation.

**Keys.**

- *Tenant sealing key:* an X25519 pair per account. The server stores the
  public half and its version. The private half is never on the server; it
  exists only inside device grants and the recovery blob.
- *Device key:* an X25519 pair per device or client install. In a browser it
  is stored in IndexedDB on Cellar's origin, wrapped under a non-extractable
  WebCrypto AES-GCM key where the browser allows it. On WebKit, storing a
  `CryptoKey` in IndexedDB crashes the page, so there, and in the Excel task
  pane on Mac, the key is stored as raw bytes. *Non-extractable* stops our
  script from copying the key bytes, not from using the key, so it doesn't
  help against caveat 2. In the LibreOffice extension the private half is in
  the OS keychain only (Windows Credential Manager, the macOS Keychain, or a
  Secret Service on Linux), with no file fallback.
- *Device grant:* the tenant key history sealed to one device's public key.
- *Recovery code:* 128 random bits, generated on the device and shown once as
  12 BIP-39 words. It derives the key for the recovery blob, which the server
  stores and cannot open. There is no passphrase-only backup, because the
  server could guess a human passphrase offline.
- *Your login password is not a key.* A password reset leaves your data
  readable.

**Adding a device.** A new device posts its public key. On a device that's
already unlocked, you compare an 8-word safety code (88 bits, derived from the
new device's public key and your account id) and approve it. The only function
that seals a grant for another device, `sealGrantForDevice`, takes the code
you confirmed and recomputes it. Requests that change who can read (grant,
revoke, rotate, replace the recovery blob) must answer a single-use challenge
the server sealed to the current tenant key. The client answers only a
well-formed 63-byte challenge, which a sealed record can never be, so the
server can't use a challenge to get a record opened.

**The sealed record.** `0x01 ‖ key version (u16, big-endian) ‖
crypto_box_seal(sodium_pad(canonical JSON))`. The JSON is
`{"f":{…fields}, "id":<row id>, "table":<name>, "tenant":<account id>, "v":1}`
with keys sorted at every level. A sealed box takes no associated data, so the
binding is inside the plaintext: the client checks `tenant`, `table` and `id`
against the row it fetched and refuses a mismatch. Unknown format bytes and
unknown key versions fail closed.

**A sealed box has no sender authenticity.** The server seals, so a
compromised server can forge, drop or replay rows, and a client can't tell.

**Where plaintext exists on the client.**

- In the browser and the Excel task pane, opened records are in page memory.
  Categorization (`packages/categorize`) runs there over opened records, and
  its result is never sent anywhere. The pages that open data need
  `'wasm-unsafe-eval'` in their CSP for libsodium's WebAssembly, never with
  `'unsafe-eval'` or `'unsafe-inline'` (`apps/web/src/security-headers.ts`).
- In the LibreOffice extension, opened records are in the Python process
  during a Refresh and are then written to the spreadsheet, never to a file,
  log or document property of the extension's own. The opened tenant keys are
  wiped after each Refresh, but Python can't wipe its immutable copies of the
  key or the records; they stay in process memory until reused, and can reach
  swap or a crash dump.
- Once written into a spreadsheet, data is outside Cellar's protection
  (caveat 3).

**Structural rules, enforced by tests and lint rather than by convention.**
`packages/seal` exports nothing that opens. `packages/unseal` imports
`client-only` first, so a Next.js server component that imports it fails the
build. In `apps/web`, only `src/lib/keys/device-store.ts` may use WebCrypto
(`subtle`), to wrap the device key. In the LibreOffice extension,
`scripts/lint.py` allows `ctypes` only in `sodium.py` and `keychain.py`,
refuses Python's `random`, `secrets` and `os.urandom` (key material comes from
libsodium only), and refuses unverified TLS, formula-writing calls and any
logging.

## Client threat notes

**All spreadsheet clients.**

- *The plaintext lives in the file.* After a refresh, the data sits in the
  workbook. Cellar's encryption doesn't reach it, and deleting a Cellar
  account doesn't delete it.
- *Token theft.* A spreadsheet client holds a read-only token for the export
  routes, valid for up to 90 days or until revoked, with no device binding. A
  stolen token reads sealed rows; with a stolen device key as well, it reads
  your data. Malware running as you can reach both. A compromised computer is
  out of scope.
- *Formula injection.* Text columns are formatted as text before values are
  written, so a merchant name starting with `=` stays text.

**Excel add-in.**

- The token is in the task pane's `localStorage` on Cellar's origin, never in
  the workbook, so a shared workbook carries no token. An XSS on our origin
  would reach it; the control is a strict nonce-based CSP on the add-in's
  pages and no HTML built from data.
- Office.js is loaded from Microsoft's CDN, isn't SRI-pinned, and runs beside
  the device key and the opened keys (caveat 2).
- *Automatic fill* is on by default after a workbook's first fill. Excel then
  loads the add-in hidden whenever that workbook opens, and checks for new
  records every 5 minutes while it stays open. It only uses the token and
  device key that Excel already holds: it never enrols, pairs or opens a
  dialog. It doesn't run on Mac, where the key is stored as raw bytes.
- Once any fill has opened the keys, they stay in memory until the workbook
  closes, on every platform. Unticking automatic fill stops the checks but
  does not drop the opened keys.

**LibreOffice extension.**

- *TLS.* It uses the system's default TLS context, and only if that holds no
  CA certificates does it load the Mozilla CA bundle shipped in the `.oxt`.
  Hostname checking and certificate verification are always on, with TLS 1.2
  as the minimum. It calls only the one configured `https://` origin.
- *Native library.* It loads libsodium by absolute path from its own `vendor/`
  directory, never from a search path, and only after checking the file's
  SHA-256 against `vendor/manifest.json` and the library's version. That check
  catches corruption, not tampering: someone who can write the extension's
  directory can rewrite the manifest too. On macOS the library is unsigned, and
  the extension refuses to load it if it carries a quarantine attribute.
- *Storage.* The token is in LibreOffice's password store, kept only under a
  master password. The device key is in the OS keychain.
- *Distribution.* The `.oxt` is unsigned, and there is no update channel.

## What we don't claim

- **Not zero-knowledge, and not end-to-end encrypted.** Our server receives
  your data in plaintext from your bank's data network and seals it, so it is
  one of the ends. It also holds the bank token and serves the client code
  that holds your key.
- **Not "we never see your data".** See caveats 1 and 2.
- **Not that the server is honest about what it stores.** It can forge, drop
  or replay sealed rows.
- **Not that a modified web app or task pane would be detected.** Publishing
  this source doesn't change that. We publish no hashes of the web build, the
  web build isn't shown to be reproducible, and nothing compares what users
  load with what was published. For the LibreOffice extension you can make
  that comparison yourself; we don't make it for you.
- **Not post-quantum.**
- **Not that we can recover your history.** If every device and the recovery
  code are lost, nobody, including us, can open what's stored. Starting fresh
  re-syncs what your bank still provides; your edits and category rules are
  gone.
- **Not memory zeroing.** JavaScript and Python don't let us guarantee that
  key or record bytes are gone from memory.
- **Not protection on a compromised computer.** Malware running as you can
  reach the stored device key and token in every client.
