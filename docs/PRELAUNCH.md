# Pre-launch punch list

Recorded, NOT to be built until the owner says.

1. Invoice customer identity: saved-customer picker with an easy "Add customer"; no silent customer creation.
2. CAPTCHA / signup abuse protection before public signup.
3. Plaid update mode / reauth handling, and re-verify reconnect + account-history continuity against a real bank before production Plaid.
4. Invoice amount-field overflow.
5. React #418 hydration mismatch: logs once per full page load on every route, source not identified. Keep as a defect; do not treat as harmless.
6. Manual credit-card account creation, for cards that cannot connect through Plaid (a liability account with an explicit owner-entered starting balance). Not implemented; Plaid card support only (see below).
7. CONFIRMED UX DEFECT (owner, 2026-12-10): Plaid Link account selection. Adding a credit card showed Card 3333 and Card 9999 with NO per-account selection controls (all or nothing), and our exchange route then created every returned account. Do not assume a customer consented to adding every account Plaid returns. FIXED IN CODE (pending deploy + owner config): BCB confirmation screen (nothing preselected, nothing added without a choice, abandoned connections revoked and deleted) plus an optional Plaid Multi-select customization; see docs/PLAID_ACCOUNT_SELECT.md. Side effect today: sandbox Card 9999 (Business Credit Card) exists in the books with no starting balance; left unchanged on the owner's instruction.
8. Plaid sandbox card payments arrive with POSITIVE amounts (AUTOMATIC PAYMENT rows on Card 3333), contrary to Plaid's sign convention; a real bank should send them negative. Decide before production Plaid how the app treats a card row whose category says payment but whose sign says charge (flag it, do not silently flip).
9. Audit-log entry for automatic expiration cleanup. Cancelling a pending connection already logs `bank.connect_cancelled`, but when an abandoned pending connection is cleaned up automatically (customer's next visit or the daily cron) nothing is logged. Add an entry (for example `bank.connect_expired`) recording WHICH pending connection was cleaned up (the Plaid item id and the user) and WHEN, plus how many staged accounts were discarded. Never log tokens, secrets, credentials, or account numbers. Not implemented.
10. Interest income. The bank-feed choices have no "interest income" option (INTRST PYMNT rows on Savings: 3 x $4.22). BCB needs a simple way to record bank interest as income: credit an interest-income account and debit the bank account. It must NOT be treated as a customer payment (no invoice) or an owner contribution (not owner money). Needs an Interest Income chart account, a plain-language option in the bank feed, income reports and tax/profit effects checked, and tests. Not implemented.

Notes (not defects)
- Demo accounts Business Checking (4821) / Business Savings (1198) have no starting balances; Cash Available shows "Starting balances needed for 2 accounts". Leave them alone.
- `db/pending/stage_g3_drop_plaintext_token.sql` must NOT be applied until the old Tartan item's plaintext token is dealt with.
- Adding an account to an already-connected bank uses a separate card-only Plaid link (new Plaid item, credit cards only). Plaid update mode on the existing item (item 3) is the longer-term alternative.

## Verification status of the account-selection work (2026-12-11, owner-accepted)
Verified (live, sandbox):
- Pending connection staging: a new connection is held as pending; offered accounts are staged; nothing is created in the books.
- Cancellation: "Don't add any" revokes and removes the pending connection and its staged accounts.
- Expiration cleanup: an expired pending connection (and its encrypted token and staged accounts) is removed by the real cleanup path.
- Existing-account protection: an account that looks like one already connected (same bank, last 4, kind) is shown, disabled, and cannot be added.
- Existing bank connections remain operational: both active connections kept syncing with no reauth flags, no duplicates and no ledger changes.

Unverified:
- Selecting exactly one new account out of several available accounts (blocked in sandbox because every First Platypus account is a lookalike of an existing one; needs a sandbox user with new last-4 digits).
- Successful authentication of the scheduled Vercel Cron job (the job is listed Active, daily 09:17 UTC; the status code of a real run, 200 vs 401, has not been seen; `CRON_SECRET` use is unconfirmed).
