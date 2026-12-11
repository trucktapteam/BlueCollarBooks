# Live acceptance tests and current baseline (2026-12-11)

All tests ran in production (https://www.bluecollarbookspro.com) on the sandbox user using Plaid Sandbox and test data only. Plaid is still in sandbox, Stripe is test mode, public signups are off. Each test was approved before it started, ran through the normal customer-facing workflow, and was verified against the ledger and, where the screen offers the figure, on screen. No test pressed Undo unless the test said so, and no existing record was modified or deleted.

## Completed tests (all PASSED and owner-approved)

| # | Test | Result in one line |
|---|------|--------------------|
| 1 | Bank interest (Oct 6, $4.22, Savings) | Dr Savings / Cr Interest Income. No invoice, payment or owner row. Reported as "Bank interest earned". |
| 2 | $500 invoice, payment, bank deposit match (ABC Steel) | Two entries. Matching the deposit linked the existing payment and posted nothing new. A/R back to $0, no double-counted income. |
| 3 | Loan received ($500) and loan payment ($80 principal + $9.40 interest) | Dr Checking / Cr Loan; Dr Loan + Dr Interest Expense / Cr Checking. Loan owed $420. |
| 4 | Owner draw then Undo (McDonald's $12) | Separate reversing entry, original intact, row returned to To review. |
| 5 | $100 invoice, payment, void payment only | Reversal posted, application removed, invoice reopened (not voided). |
| 6 | Edit unpaid invoice $100 to $120 | Reversal plus new entry. A/R $120, income $620, cash figures unchanged. |
| 7 | Owner contribution (Nov 8, $500) | Dr Checking / Cr Owner Contributions. Not income. |
| 8 | New sandbox bank (First Gingham) with opening balance | Opening balance $1,035.00 as of Dec 2 through the dashboard form: Dr Gingham / Cr Opening Balance Equity. Bank balance $1,000 explained by $35 net unrecorded activity. |
| 9 | Vendor purchase ($60, Dec 3, Office) | Dr Office $60 / Cr Gingham $60, one expense, one match, traceable to the imported bank row. |
| 10 | Vendor refund ($25, Dec 4, Office) | Dr Gingham $25 / Cr Office $25 as its own refund record and entry. Net Office $35. No income created. Gingham reconciled: books $1,000 = bank $1,000. |
| 11 | Undo of the vendor refund (Dec 4, $25, Gingham) from the Bank Feed Recorded tab | Separate reversing entry (Dr Office $25 / Cr Gingham $25, memo "Voided", dated Dec 4, `reverses_entry_id` = original). Original entry untouched. Refund row kept with `voided_at`; match kept with `undone_at` and "You undid it."; no live match; feed row back in To review. $60 purchase and its match untouched. See baseline below. |
| 12 | Re-record the same Dec 4 $25 vendor refund (Office) from the Bank Feed after the Undo | New refund record and new entry (Dr Gingham $25 / Cr Office $25, dated Dec 4). No duplicate-looking warning. Original refund entry and its reversal unchanged; old refund row still voided; old match still undone. One live match, pointing at the new refund. Every figure back to the test 10 baseline. |

## Baseline after test 12 (restored; the starting point for the next test)

Ledger: 33 journal entries, all balanced (original refund entry `e0fe4437…`, its reversal `1b24d13c…`, and the new refund entry, all intact). 2 refund records: `5a86b20d…` voided, `0bf7a1d1…` active. The refund transaction has two match rows: the old one undone ("You undid it.") and one live match to the new refund. 9 active bank matches. 44 bank feed rows (35 To review, 9 Recorded).

Reports and balances are identical to the test 10 baseline: Gingham $1,000 (bank $1,000, "They agree", 0 unrecorded, $0 unexplained), Office $35, cash Money In $504.22 / Money Out $48.73 / Profit $455.49, accrual Profit $575.49, December cash profit $460.67 (Money Out $39.33), December accrual $80.67 (ledger only). Opening Balance Equity -$140.28, Owner Contributions $500, A/R $120. The $60 purchase and its match were not touched. Other accounts' reconciliation is unchanged (Card 3333 still carries its pre-existing $12,471 unexplained gap).

Move Money: by default only the active refund is listed (with Edit and Void). Under "Show voided" the old refund also appears, struck through and greyed with a "Voided" label and no buttons. The two rows use identical wording and the same date, so only the styling tells them apart (punch list 31).

Test 12 shows that an undone bank transaction can be recorded again without editing any historical record, and that the Undo plus re-record cycle leaves no duplicate financial effect.

## Baseline after test 11 (superseded by the baseline above)

Ledger: 32 journal entries, all balanced. 44 bank feed rows (36 To review, 8 Recorded, 0 Pending, 0 Ignored). 8 active bank matches. 0 live refunds.

Reports (2026): cash view Money In $504.22, Money Out $73.73, Profit $430.49. Accrual view Money invoiced $620, Profit $550.49. December: cash profit $435.67 (dashboard), Money Out $64.33, accrual profit $55.67 (ledger only).

Balances: Gingham (4455) $975 (bank $1,000, +$25 is the one unrecorded refund row). Office $60. Opening Balance Equity -$140.28, Owner Contributions $500, Accounts Receivable $120. All other balances as in the test 10 baseline below.

Note: the Undo reversal is dated Dec 4 (the original date), not Dec 11 (punch list 30). The voided refund appears in Move Money only under "Show voided", struck through and labelled Voided (punch list 29).

## Baseline after test 10 (the starting point for test 11; superseded by the baseline above)

Ledger: 31 journal entries, all balanced. 44 bank feed rows (35 To review, 9 Recorded, 0 Pending, 0 Ignored). 7 bank-linked accounts in the books. 9 active bank matches (plus one undone owner-draw match).

Reports (2026): cash view Money In $504.22, Money Out $48.73, Profit $455.49. Accrual view Money invoiced $620, Profit $575.49. December: cash profit $460.67 (dashboard), accrual profit $80.67 (ledger only), Money In $500, Money Out $39.33.

Balances: Gingham Checking (4455) $1,000 (bank $1,000, reconciled). First Platypus Checking (0000) $368.65 (bank $110, difference +$258.65, 13 unrecorded, fully explained). Savings (1111) $251.56 (bank $210, +$41.56, 4 unrecorded, fully explained). Card 3333 owed $385 (bank $410; a pre-existing $12,471 unexplained gap, not caused by any test). Card 9999 books $0 with no starting balance (bank owes $5,020). Accounts Receivable $120. Loan owed $420. Opening Balance Equity -$140.28. Owner Contributions $500. Owner Draws $0. Income $620. Interest Income $4.22. Interest Expense $9.40. Meals $4.33. Office $35.

Records: invoice #26000 ABC Steel $500 (paid); invoice #26001 ABC Steel $120 (Sent, $120 owed); payments $500 (applied, matched) and $100 (voided); loan "Sandbox Test Loan"; refund $25 (Gingham); starting balances on Gingham, First Platypus Checking, Savings and Card 3333.

Still untested live: customer refunds (not supported, punch list 19), equipment purchase and financing, unapplied customer payment, edits and corrections of other record types (payment, loan payment, transfer), Undo of kinds other than owner draw.

## Standing rules for further tests

Every acceptance-test database query must be explicitly scoped to the designated sandbox user (`user_id = '2d9742fc-10cb-4859-a8a8-9b2326a7f30d'`, including counts, balances, sums and reports; join through a user-scoped table when a table has no `user_id`). An unscoped query reads other users' data and can show misleading figures (on 2026-12-11 an unscoped count briefly showed 41 entries instead of 33). Sandbox and test data only; no switching Plaid or Stripe to production; no public signups; no new feature work outside the approved scope; stop if any figure differs; no direct database writes for accounting; do not press the account relink prompt (punch list 21); documentation-only commits are local, and the owner pushes and deploys.

## Finding: why recorded feed rows still show `review_state = 'open'`

`plaid_transactions.review_state` only holds `open` or `unsure` (a check constraint allows nothing else) and means "has the owner flagged this as not sure". `open` is the default for every row and says nothing about whether it has been recorded. Whether a row is recorded is derived, not stored: the `bank_feed` view left-joins `bank_matches` where `undone_at is null`, and reports state `recorded` whenever a live match exists (otherwise excluded, unsure, pending or needs_review). So `bank_matches` is the authoritative recording state, and the Bank Feed tabs and the reconciliation panel read that view.

Duplicate-posting protection, from the definitions read on 2026-12-11 (no duplicate attempt was made and no sync was run):

1. `_bank_txn_for_resolve` locks the feed row (`for update`) and refuses a transaction that already has a live match ("This transaction is already recorded.").
2. Partial unique indexes on live matches: one live match per bank transaction (`bank_matches_txn_live`) and one per target record (expense, payment, owner transaction, transfer side, loan, loan payment, refund, interest). A second insert fails and `_link_bank` reports it as already linked.
3. A deferred check (`_match_problem`) verifies amount, sign, account and non-voided target on every match write.
4. A resync cannot create a second copy: `apply_plaid_sync_page` upserts by Plaid transaction id (`on conflict (id)`), takes a per-user advisory lock, and does not touch `bank_matches` or `review_state`. A pending transaction replaced by its posted version moves the existing match to the posted row (`_supersede_pending`), and a removed transaction releases its match with a note while keeping what was recorded.

Open question (not tested, not confirmed as a defect): when Plaid later MODIFIES the amount, date or account of an already-recorded transaction, the upsert updates the feed row but the match checks above run only when a match is written, so it is not verified how the app surfaces a recorded item whose bank amount has since changed. Worth a targeted SQL test before launch (tracked as punch list item 28, together with removed and pending-to-posted cases).
