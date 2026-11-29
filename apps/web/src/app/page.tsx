import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { PrivacyLimits } from "@/components/privacy-limits";
import { getSession } from "@/lib/server-api";

// Signed-out home page. The privacy copy follows SECURITY.md rev 120 §2 (the
// claim and its four-point caveat) and §3.3, as supplied by the CTO on PRI-1564.
// Do not reword it or drop the caveat: "cannot open it" may only appear on a page
// that carries all four points. Nothing here loads from another origin.
export default async function HomePage() {
  if (await getSession()) redirect("/accounts");
  return (
    <div className="space-y-14">
      <section>
        <h1 className="text-4xl font-semibold tracking-tight">Your money, in your spreadsheet, kept to yourself.</h1>
        <p className="mt-4 max-w-2xl text-lg text-muted-foreground">
          Cellar connects to your banks and brokerages, syncs balances and transactions automatically, and puts them where
          you actually think: a spreadsheet. Your stored transactions are sealed to a key that only your devices
          hold. Our servers sync them and store them, but can&apos;t open what they store. That has limits, and we{" "}
          <a href="#not-h" className="underline underline-offset-4">list them below</a>.
        </p>
        <p className="mt-6">
          <Button asChild size="lg">
            <a href="/login">Sign in</a>
          </Button>
        </p>
        <p className="mt-4 text-sm text-muted-foreground">
          No third-party analytics on this page. No trackers, no pixels, no session recording, no fonts loaded from
          someone else&apos;s server.
        </p>
      </section>

      <section aria-labelledby="how-h">
        <h2 id="how-h" className="text-2xl font-semibold tracking-tight">How it works</h2>
        <ol className="mt-4 space-y-5">
          <li>
            <h3 className="font-medium">1. You authenticate with your bank, not with us.</h3>
            <p className="mt-1 text-muted-foreground">
              Cellar connects through Akoya, a bank-owned data network that is fully API-based, with no screen-scraping.
              You log in on your bank&apos;s own site and authorize the connection there. Cellar never receives, never
              transmits and never stores your banking username or password.
            </p>
          </li>
          <li>
            <h3 className="font-medium">2. Your data is sealed to a key that only your devices hold.</h3>
            <p className="mt-1 text-muted-foreground">
              Before Cellar imports anything, your browser creates a key. Its private half stays on your devices, and a
              12-word recovery code that you keep can restore it. Our servers never receive the private half or your
              recovery code. They store the public half, and copies of the private half locked to each of your devices or
              to your recovery code, which they can't unlock. Each transaction and balance is sealed to that key before it is stored. Row-level security on every table keeps
              each customer&apos;s rows apart, with four narrow, documented exceptions: sign-in, bank notifications,
              clean-up after a key reset, and our metadata-only operator view. None of them can bypass it, and the
              application has no superuser path around it.
            </p>
          </li>
          <li>
            <h3 className="font-medium">3. Our servers store your history but can&apos;t open it.</h3>
            <p className="mt-1 text-muted-foreground">
              Cellar&apos;s server code has no function that opens a sealed record. When you view your accounts and
              transactions, the server sends the sealed records to your browser or your Excel add-in, and they are opened
              there. The few secrets our servers must use, such as the token that lets us fetch from your bank, are
              decrypted on one code path that writes an audit record before it returns anything. Our servers still see
              new transactions for the seconds a sync takes, and they hold that bank token.{" "}
              <a href="#not-h" className="underline underline-offset-4">What we are not claiming</a> says what that
              means.
            </p>
          </li>
          <li>
            <h3 className="font-medium">4. Then it goes where you work: your spreadsheet, or this website.</h3>
            <p className="mt-1 text-muted-foreground">
              Once you unlock this browser with your key, the Cellar website shows your accounts, balances and
              transactions, opened here in your browser. The Excel add-in (Excel on the web and Windows desktop) opens
              them the same way, inside Excel. A LibreOffice Calc extension is built and still being tested. Google
              Sheets and Power Query connections are on hold until they can open your sealed records safely. Data you
              pull into a spreadsheet is unencrypted in that file.
            </p>
          </li>
        </ol>
      </section>

      <section aria-labelledby="see-h">
        <h2 id="see-h" className="text-2xl font-semibold tracking-tight">Here is our entire view of your account.</h2>
        <p className="mt-3 text-muted-foreground">Our operator tooling can show us:</p>
        <ul className="mt-3 list-disc space-y-2 pl-6 text-muted-foreground">
          <li>
            <strong className="text-foreground">Your connections:</strong> which institutions you&apos;ve connected (by
            name), the type and status of each account, when each consent expires, when each connection last synced,
            and whether that sync succeeded or failed, with the error class.
          </li>
          <li>
            <strong className="text-foreground">Your volume:</strong> how many accounts, transactions and categories you
            have. That is counts only, never the contents.
          </li>
          <li>
            <strong className="text-foreground">Sync and webhook activity:</strong> each sync, when it started and
            finished, and how many transactions it added, changed or left alone; job counts and error rates; for each
            bank notification, its type, when it arrived, whether it passed our URL-token check, whether it was processed or
            was a duplicate.
          </li>
          <li>
            <strong className="text-foreground">Decryption audit records:</strong> when one of the secrets our servers
            hold for you, such as your bank connection&apos;s token, was decrypted, by what kind of actor, which table
            and which columns, how many rows, and whether it succeeded. These record that a decryption happened, never
            the value.
          </li>
          <li>
            <strong className="text-foreground">Your account:</strong> when it was created, its status, how many users it
            has, when they last logged in, and how many sessions are active.
          </li>
          <li>
            <strong className="text-foreground">Deletion receipts:</strong> if you delete your account, when you asked,
            when it finished, confirmation that Cellar&apos;s access to each bank was ended and your key was erased from our
            live database, and how many rows were deleted.
          </li>
        </ul>
        <p className="mt-4">
          <strong>Two things that list gives away, said plainly.</strong> We can see which banks you use, and how many
          transactions arrive at each sync and when. We&apos;d rather tell you than have you find it in the docs.
        </p>
        <p className="mt-4 text-muted-foreground">
          That list is complete. It is exactly what our operator database role can read. Our tooling cannot show us
          merchant names, amounts, balances, transaction descriptions, categories or account numbers, because it was
          built without the ability to display them, not because we&apos;ve agreed not to look. Our servers also hold no key that opens them.
        </p>
      </section>

      <section aria-labelledby="collect-h">
        <h2 id="collect-h" className="text-2xl font-semibold tracking-tight">What we don&apos;t collect.</h2>
        <ul className="mt-4 list-disc space-y-2 pl-6 text-muted-foreground">
          <li>
            <strong className="text-foreground">No third-party analytics.</strong> No Google Analytics, no Segment, no
            Mixpanel, no Meta or LinkedIn pixel, no session recording or heatmaps. Not on this page, not in the product.
          </li>
          <li>
            <strong className="text-foreground">No third-party fonts, scripts or embeds.</strong> Everything on this page
            is served from our own domain, so nothing you do here is visible to another company.
          </li>
          <li>
            <strong className="text-foreground">No advertising identifiers, no device fingerprinting, no location, no
            contacts, no cross-app tracking.</strong>
          </li>
          <li>
            <strong className="text-foreground">No bank passwords.</strong> We never receive your bank username or
            password, so we can&apos;t lose them.
          </li>
          <li>
            <strong className="text-foreground">No data sold, rented or shared with brokers, partners or &ldquo;trusted
            affiliates.&rdquo;</strong> There is no version of Cellar&apos;s business that involves monetizing your
            transactions. You pay us; that&apos;s the model.
          </li>
          <li>
            <strong className="text-foreground">No model training on your data, and no AI reading it.</strong> No machine
            learning, nothing shipped to an AI vendor, nothing used to train anything.
          </li>
        </ul>
        <h3 className="mt-6 font-medium">And here&apos;s what we do hold, in plain language:</h3>
        <ul className="mt-2 list-disc space-y-2 pl-6 text-muted-foreground">
          <li>Connection metadata: the list above.</li>
          <li>Your transactions, balances and holdings, sealed to your key. Our servers can&apos;t open them.</li>
          <li>
            Next to each sealed record, a few bookkeeping fields we keep unsealed: which account a transaction belongs
            to, whether it is pending, and when it was stored and last changed. From these, someone holding our database
            could count your transactions per account and see which are pending. They could not read an amount, a date, a
            description, a merchant or a balance.
          </li>
          <li>
            Your email address, which is not encrypted, and the token for each bank you connect, encrypted under a key
            our servers hold, because sync needs it.
          </li>
        </ul>
      </section>

      <PrivacyLimits />
    </div>
  );
}
