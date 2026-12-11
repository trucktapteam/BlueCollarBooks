# Pre-launch punch list

Recorded, NOT to be built until the owner says.

1. Invoice customer identity: saved-customer picker with an easy "Add customer"; no silent customer creation.
2. CAPTCHA / signup abuse protection before public signup.
3. Plaid update mode / reauth handling, and re-verify reconnect + account-history continuity against a real bank before production Plaid.
4. Invoice amount-field overflow.
5. React #418 hydration mismatch: logs once per full page load on every route, source not identified. Keep as a defect; do not treat as harmless.
6. Manual credit-card account creation, for cards that cannot connect through Plaid (a liability account with an explicit owner-entered starting balance). Not implemented; Plaid card support only (see below).

Notes (not defects)
- Demo accounts Business Checking (4821) / Business Savings (1198) have no starting balances; Cash Available shows "Starting balances needed for 2 accounts". Leave them alone.
- `db/pending/stage_g3_drop_plaintext_token.sql` must NOT be applied until the old Tartan item's plaintext token is dealt with.
- Adding an account to an already-connected bank uses a separate card-only Plaid link (new Plaid item, credit cards only). Plaid update mode on the existing item (item 3) is the longer-term alternative.
