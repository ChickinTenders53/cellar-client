// The one copy of "What we are not claiming" (SECURITY.md rev 128 §2 caveat and §15). It renders on the
// landing page and on /privacy, so the two cannot drift apart. Keep the text exactly as the CTO supplied it
// on PRI-1564. This is the only place besides those two pages where "cannot open" may appear.
export function PrivacyLimits() {
  return (
    <section aria-labelledby="not-h" className="rounded-lg border border-border bg-card p-6">
      <h2 id="not-h" className="text-2xl font-semibold tracking-tight">What we are not claiming.</h2>
      <div className="mt-3 space-y-3 text-muted-foreground">
        <p>This is not end-to-end encryption and it is not zero-knowledge, and we won&apos;t call it either.</p>
        <p>
          Your stored transaction history is sealed to a key that only your devices hold. Cellar&apos;s servers store it
          and send it back to you, but they cannot open it. Neither can someone who steals our database or backups, our
          cloud provider, or someone who compels us to hand over what we&apos;ve stored. That protection has four
          limits:
        </p>
        <ol className="list-decimal space-y-2 pl-6">
          <li>
            <strong className="text-foreground">New data, and the bank token.</strong> To sync with your bank, our
            servers fetch your new transactions and hold them in memory while the sync runs, usually for seconds, before
            sealing them to your key. They also hold the token that lets them fetch from your bank. So someone who took
            over our servers, or compelled us, could capture new transactions as they arrive, and could use that token
            to download again whatever your bank still provides, up to two years of history, depending on your bank.
            Disconnecting your bank revokes the token and closes both.
          </li>
          <li>
            <strong className="text-foreground">The app we serve.</strong> The web app and the Excel add-in are served
            by Cellar. After its first fill, a workbook fills automatically unless you turn that off: the add-in then loads every time you open that workbook, without a click. Once
            the add-in has opened your key, it keeps it in memory for as long as the workbook stays open.
            Someone who took over our servers, or compelled us, could ship a modified version that reads your
            key the next time it loads, and that exposes what&apos;s already stored. The Excel add-in also runs
            Microsoft&apos;s Office.js, a script Microsoft can change at any time, in the same page as your key,
            so the same is true of Microsoft. A client that doesn&apos;t load its code from us or from Microsoft
            would avoid this. Cellar doesn&apos;t offer one yet.
          </li>
          <li>
            <strong className="text-foreground">Your spreadsheet is yours.</strong> Data you pull into Excel, Google
            Sheets or LibreOffice is unencrypted in that file. If it&apos;s a Google Sheet or a OneDrive workbook,
            Google or Microsoft can read it.
          </li>
          <li>
            <strong className="text-foreground">Not quantum-resistant yet.</strong> The key exchange (X25519) is not
            post-quantum. Someone who copies the sealed data today could open it if a large enough quantum computer is
            ever built. We&apos;ll move to a post-quantum format once audited implementations are available.
          </li>
        </ol>
        <p>
          Cellar runs on AWS. Amazon sees only sealed data at rest, but it operates the machines where sync happens, so
          point 1 applies to Amazon too.
        </p>
        <p>
          Limits 1 and 2 would each take a deliberate step on our side, such as a deploy or unusual calls to your bank.
          We don&apos;t yet run anything that would detect one, so we don&apos;t claim we would notice. Sealing stops our
          servers from reading what they store. It doesn&apos;t prove they stored it faithfully.
        </p>
        <p>
          If you want a vendor that genuinely cannot decrypt your data, that exists, and it requires giving up
          automatic sync — keys derived from your passphrase, never sent to a server, transactions entered by hand.
          That&apos;s a real trade and for some people it&apos;s the right one.
        </p>
      </div>
    </section>
  );
}
