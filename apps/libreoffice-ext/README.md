# Cellar for LibreOffice Calc (PRI-190)

A Python UNO extension (`.oxt`) with a **Cellar** menu (Tools > Add-Ons) and toolbar: **Connect**, **Accounts...**, **Refresh**, **Sign out**.
Refresh reads your **sealed** records from `/export/v1/sealed`, opens them on this computer with a device key held in the OS keychain, and writes the **Accounts**, **Transactions** and **Balance History** sheets of the open spreadsheet. The server never sends this extension plaintext: the old `/export/v1/accounts|balances|transactions` reads are gone from the code and `scripts/lint.py` refuses them.
**Sandbox data only in this phase.** Design: `docs/SECURITY.md` §20.4 (pairing, storage), §20.9 (TLS, formula injection, distribution).

## What lives where

| Path | What |
|---|---|
| `src/pane.py` | The UNO component (`com.privatefinance.pane.Job`). Menu and toolbar items call it with `service:...Job?connect\|refresh\|signout\|about`. |
| `src/pane_ext/api.py` | The only network code. One `https://` origin, bearer token, no cookies, redirects refused, timeouts, size cap. Errors carry a code, never a body. Routes: `pair`, `token/revoke`, `keys/state`, `keys/devices`, `keys/devices/grant`, `sealed`. |
| `src/pane_ext/sealed.py` | The sealed pull (port of the Excel add-in's `frame.ts`, `sealed.ts` and `sealed-map.ts`): strict frame parsing, paging with a cursor that must advance, tombstones (highest seq per table and id wins), opened records as the rows the sheets read. |
| `src/pane_ext/cursor.py` | The sync cursors, in the spreadsheet's user-defined properties (`PaneSyncCursor`). |
| `src/pane_ext/{device,keychain}.py` | One-time device enrolment and the OS keychain entry that holds the device key. |
| `src/pane_ext/tlsctx.py` | TLS context: the default one, plus the CA bundle shipped in the `.oxt` if the default store is empty. Verification is never off. |
| `src/pane_ext/store.py` | Token in LibreOffice's `PasswordContainer`, keyed by the API origin. Our own file in the profile holds origin and expiry only. |
| `src/pane_ext/writer.py` | Upserts cells with `setDataArray` only, the number format (Text for text columns) set before any value. Finds Cellar's columns by header text. Removes the rows the server deleted, by ID. |
| `src/pane_ext/{controller,refresh,model,protocol,ui,wiring}.py` | Flows, the sheet layouts and upsert plan (`model.py`), input rules, dialogs (built in code, no dialog XML). |
| `ca/ca-bundle.crt`, `ca/SOURCE.txt` | Pinned certifi snapshot and its hash. `scripts/refresh-ca.sh` re-pins it; do that with each release. |
| `src/pane_ext/sodium.py` | The only crypto binding: ctypes over the libsodium in `vendor/`, opened by absolute path after a SHA-256 check against `vendor/manifest.json`. Any failure is `crypto_unavailable`, never a fallback. |
| `src/pane_ext/unseal.py` | Python port of the device key model: `generate_keypair`, `safety_code`, `open_grant`, `open_record`. Every primitive is a libsodium call. |
| `vendor/` | libsodium 1.0.22 for Windows x64, macOS (one universal dylib) and Linux x86_64, plus `manifest.json` with their hashes. `scripts/vendor_sodium.py` produces it from minisign-verified releases; the Linux library is built by the `lo-sodium-linux` heavy job from a digest-pinned image. |
| `scripts/build.py` | Builds `dist/pane-libreoffice-<version>.oxt` and `.sha256`, byte-for-byte reproducible. |
| `scripts/lint.py` | Compiles everything and refuses `CERT_NONE`, unverified contexts, `setFormula*`, `http://`, direct network calls, the retired plaintext export paths, and any `print`/logging. |

## Build

```sh
pnpm --filter @pane/libreoffice-ext build    # python3 scripts/build.py -> dist/*.oxt and dist/*.oxt.sha256
pnpm --filter @pane/libreoffice-ext lint
pnpm --filter @pane/libreoffice-ext test     # unit tests, stdlib only; needs python3 and openssl
```

## Install and update by hand (there is no update channel)

1. Check the download against its published SHA-256: `shasum -a 256 -c pane-libreoffice-<version>.oxt.sha256`.
2. LibreOffice: Tools > Extension Manager > Add, pick the `.oxt`, accept, restart LibreOffice. (Headless: `unopkg add <file>.oxt`.)
3. **To update:** Extension Manager > select Cellar > Remove, restart, then Add the new `.oxt`. The extension is unsigned, so LibreOffice asks you to trust it. Installing it is trusting it: it runs Python with your privileges.
   macOS: the bundled dylib is unsigned (signing is deferred to PRI-972). If `com.apple.quarantine` is set on it (for example the files were copied out of a downloaded `.oxt` by hand), the extension refuses to load it and reports `crypto_unavailable`; installing through the Extension Manager or `unopkg` does not set the attribute. The extension never strips it.
4. If a version is cut off server-side (`426 update_required`, SECURITY.md §20.7), Refresh says so. Note: the server does not enforce this yet.

## Before you Connect: two LibreOffice settings

Tools > Options > LibreOffice > Security > Passwords:

- **Save passwords for web connections** must be ticked. It is off by default, and LibreOffice then refuses to store anything. The extension will not turn it on for you, and it checks before using your pairing code, so a refusal does not leave a token behind.
- **Set a master password.** It is required. LibreOffice 24.2 (Linux) and 26.8 (macOS) both asked for one before storing. Without one, LibreOffice's store is obfuscated, not encrypted, so the extension will not keep the token there: after storing, it checks for a master password, and if there is none it removes the entry, asks Cellar to revoke the token, and tells you nothing was stored.

## Sign in, enrol this device, and Refresh

1. In Cellar (signed in with a sandbox user): Settings > LibreOffice > Show pairing code (10 characters, 10 minutes, one use). Your encryption keys must already be set up in the Cellar web app (Settings > Encryption keys).
2. Cellar > Connect: type the Cellar address (`https://...`, no path) and the code. The extension exchanges it at `POST /export/v1/pair`, stores the token, then revokes any token it held before.
3. **Device enrolment (once per connection).** Right after Connect, the extension makes a device key pair on this computer (libsodium), keeps the private half in the **OS keychain** (macOS Keychain, Windows Credential Manager, or a Secret Service such as GNOME Keyring; there is no file fallback, and without a keychain it stops with a message), and sends only the public half to Pane. It shows eight words. In Cellar, on a device that is already unlocked, approve the new device **only if the same eight words are shown**; and the dialog closes by itself and unlocks. While it is open the extension asks Cellar for this device's status (metadata only) every 3 seconds, for at most 400 checks. If the request is rejected, expires or is replaced, it clears the words and waits for you to press **Check again**; it never re-enrols on its own. Nothing polls once the dialog is closed. The approval gives this device its key; the extension opens the grant with the keychain key each Refresh and wipes the opened keys when Refresh ends. Sign out deletes the keychain entry.
4. Cellar > Accounts... (optional): a nested picker, one tri-state group per bank connection with its accounts indented below; groups collapse. The choice is saved in this spreadsheet as account ids only, new accounts are ticked by default. It filters on this computer; the server is not told which accounts you ticked. Changing the choice makes the next Refresh pull everything again.
5. Cellar > Refresh: pulls what is new, opens it here, and **upserts** it into the **Accounts**, **Transactions** and **Balance History** sheets (see below). Refresh writes your decrypted data into the file; Cellar cannot see or protect that copy, and deleting your Cellar account does not delete it.
6. Cellar > Sign out: revokes the token on the server, removes it from the password store and the device key from the keychain.

### How Refresh reads (sealed, by seq)

- `GET /export/v1/sealed?table=<t>&after=<seq>&limit=1000` for `accounts`, `balances` and `transactions`, plus `table=tombstones` for deletions. Holdings and tax lots have no LibreOffice sheet yet, so they are not read.
- Each page is a binary frame that is parsed strictly. An unknown frame version, a count or length that does not fit, trailing bytes or a bad `has_more` flag fails the whole Refresh with *"Cellar sent a response this version of the extension does not understand"* (`bad_response`); nothing is written. A page that does not advance the cursor, or `has_more` with an empty page, fails the same way. At most 200 pages (200,000 rows) per table.
- Each record is opened in memory with the device key, bound to your tenant, its table and its row id. A record that does not open is skipped, counted in the message, and **its table's cursor does not move**, so the next Refresh tries it again. The same holds when an account's own record does not open: its balances and transactions count as failed and hold their cursors, so they are pulled once the account opens. Rows of accounts you left unticked are skipped without counting.
- Everything is fetched and opened before any sheet is touched, so a failure part-way leaves the sheets as they were. The cursors are saved only after the sheets are written.
- **Tombstones.** For each table and row id the highest seq wins: a row whose latest word is a tombstone is **removed** from its sheet (the whole sheet row, matched by the ID column); a row deleted and re-created stays. If the server says the tombstone cursor is below its compaction floor (409), the read restarts once from the floor; a second 409 fails closed. Rows deleted before that floor may then stay in a sheet; delete the sheet and Refresh to rebuild it.
- **Cursors** live in this spreadsheet's user-defined properties (`PaneSyncCursor`): the seq for balances, transactions and tombstones, the tenant id and the Cellar address. Nothing secret and no data. If the tenant or the address differs from the connection that is refreshing, they are ignored and Refresh pulls everything. Accounts are always read in full (there are few, and the Account and Institution columns of the other sheets need all of them).
- Deleting an account in Cellar removes its row from Accounts. Its transactions and balances leave the sheets only if Cellar deleted them (and sent tombstones) too.

The machine must be able to reach the Cellar address (the homelab is on Tailscale only). The certificate must verify (`tailscale cert`).

## The sheets (PRI-643 layout)

Same columns, order and formats as the Excel add-in and the Google Sheets add-on. Dates are real Calc date values (`YYYY-MM-DD`; date-times `YYYY-MM-DD HH:MM` in your local time zone), money has a currency format (`$#,##0.00`, outflow negative), and the header row is bold, frozen and has an AutoFilter.

| Sheet | Columns, in order |
|---|---|
| **Transactions** | Date, Description, Amount, Account, Institution, Transaction ID, Account ID |
| **Accounts** | Account, Institution, Type, Current balance, Available, Last synced, Account ID |
| **Balance History** | Date, Account, Institution, Balance, Available, Balance ID, Account ID |

- **Account** reads like `Personal Checking ••8282`: the account name without the bank's name in front, then the last four digits of the mask (the type if the account has no name).
- **Posted transactions only.** A pending transaction is not written. It shows up on a later refresh, once it posts, under the same Transaction ID. A row already written is not removed because the bank later reports it pending again.
- **Refresh is an upsert, matched by header name and ID.** Cellar finds each of its columns by the header text in row 1, wherever it is, and matches rows on the ID column (Transaction ID, Account ID, Balance ID). You can sort the sheet, reorder Cellar's columns, or insert your own columns; the next refresh updates the right rows in place, appends new ones, and writes only under Cellar's headers. The only rows Refresh removes are those Cellar deleted (a tombstone). Transactions of an account you later untick stay in the sheet, they are just no longer updated.
- **Add your own Category column, it survives refresh.** Cellar has no category column. Add one (or any other) next to the data and it stays on its row through sorts and refreshes. Keep Cellar's header names as they are.
- **Old layout.** A sheet that still has the raw export headers (`postedDate`, `balanceId`, ...) is not touched. Refresh stops with: *"This sheet uses Cellar's old layout. Rename or delete the Transactions sheet, then refresh to create the new one."* (the sheet name is the one affected). Cellar does not migrate it, because that would mean moving columns it cannot identify safely.
- **A renamed or deleted Cellar header** also stops the refresh before anything is written: *"The Transactions sheet is missing Cellar's "Amount" column. Restore it, or rename the sheet to start a fresh one."* A sheet with that name that holds your own data and none of Cellar's headers is left alone too.
- Text columns (description, account names, IDs) are set to the Text format before any value is written, so a description that starts with `=` stays text (SECURITY.md section 20.9).

## TLS and the known HTTPS problem

On macOS the Python inside LibreOffice 26.8 has an empty default CA store (measured: `x509_ca: 0`, no `cafile`), so verification against any real server fails. `tlsctx.make_context` loads the shipped bundle when that happens (121 CAs). On Linux distro builds the default store is populated and the bundle is not used. There is no setting to skip verification, and `scripts/lint.py` fails the build if one appears.

## Cross-language vectors and the end-to-end run (PRI-959)

- `packages/unseal/vectors/sealed-v1.json` is sealed by `@pane/seal` and framed by the test-only encoder `packages/seal/test-support/frames.ts` (`gen-sealed-v1.mts`), which `apps/api/src/export/sealed-fixture-parity.test.ts` pins byte-for-byte to the API's: sealed accounts, balances and transactions, a second batch with a new row and a tombstone, the frames as the API serves them, and four must-fail records (tampered, sealed for another tenant, sealed to another key, opened as another row). `tests/test_vectors.py` opens all of it here with the real libsodium; `packages/unseal/integration/sealed-vectors.test.ts` opens the same bytes in TypeScript. Sealing is randomised, so the file is committed and never regenerated by CI.
- Python-written, TypeScript-read: the end-to-end run saves what the extension wrote while enrolling (device public key, safety words) and the TypeScript test recomputes the words from the key.
- `tests/e2e/run.py` installs the built `.oxt` with `unopkg add`, then runs real headless `soffice` with `tests/e2e/e2e_macro.py` against `tests/e2e/host_mock.py` (local HTTPS, the vectors above, `410` for the retired plaintext routes, failing the run if one is hit). It enrols, Refreshes, moves the server on one batch, and Refreshes again: sheets written, the tombstoned row gone, only the delta pulled. The OS keychain is replaced by a dict **only inside that macro**; `run.py` fails if the `.oxt` contains the harness or a keychain switch. Run it on the PC: `scripts/heavy/dispatch.sh libreoffice-e2e <ref> PRI-959`. On macOS `PANE_UNPACK=1 PANE_FAKE_PASSWORDS=1 python3 tests/e2e/run.py` runs the unpacked extension (the `unopkg` limitation above).

## What was tested, and what was not

Tested (see the PR for the output): unit tests (stdlib `unittest`, a local HTTPS stub with a throwaway CA, and a fake Calc document for the layout and upsert tests), and the end-to-end run `python3 tests/e2e/run.py [path.oxt]` (PRI-959). That run installs the built `.oxt` into a throwaway profile with `unopkg add` (or, with `PANE_UNPACK=1`, unpacks it where `unopkg` cannot register the component), then runs `tests/e2e/e2e_macro.py` inside headless `soffice` against a host mock: fresh device enrolment, the approved test device opening the committed sealed vectors with the bundled libsodium, Refresh writing real Calc sheets, a delta Refresh with a tombstone, the plaintext routes answering 410 and never being requested, and sign-out clearing the keychain and token. It also checks that no test-only marker reaches the shipped `.oxt`. The bundled libsodium loading in LibreOffice's own process is checked separately by `python3 tests/lo_run_sodium.py [--quarantine] [path.oxt]` (PRI-955). In CI the e2e run goes through `scripts/heavy/dispatch.sh libreoffice-e2e <ref> <PRI-n>`.

**Not tested:** Windows; LibreOffice older than 24.2; Linux x86_64; the menu and toolbar in a real GUI session and the real master-password and message dialogs (headless runs use a fake UI and a scripted master-password handler); installing the `.oxt` on macOS (neither `unopkg` nor the extension manager could register the Python component there: LibreOffice's bundled Python binary is killed on launch on the test machine, with and without the tool sandbox), so macOS ran the unpacked extension; real Akoya sandbox data (the real-API run used synthetic rows written through the vault); LibreOffice Online/Collabora; Flatpak and Snap builds (their sandboxes may hide the system CA store and the password container).
