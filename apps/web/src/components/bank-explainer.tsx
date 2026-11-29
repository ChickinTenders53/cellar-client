// Copy for the "before you connect" explainer. Wording follows the PRI-24-audited
// landing draft (§1.3 point 1): credentials are scoped to "username or password".
// The "reads only" line is the one sentence not taken verbatim from that draft;
// the CTO checked it against packages/akoya on PRI-185 (product calls are GET-only:
// accounts-info, balances, transactions) and supplied this exact text.
export function BankExplainer() {
  return (
    <ul className="mt-4 space-y-3 text-sm" data-testid="bank-explainer">
      <li>
        <strong>You sign in at your bank, not here.</strong> Cellar connects through Akoya, a bank-owned data network. You
        log in on your bank&apos;s own site and authorize the connection there.
      </li>
      <li>
        <strong>Cellar never sees your bank password.</strong> We never receive, transmit or store your banking username or
        password.
      </li>
      <li>
        <strong>Cellar only reads.</strong> It asks your bank for your account details, balances and
        transactions. It doesn&apos;t move money or change anything at your bank.
      </li>
    </ul>
  );
}
