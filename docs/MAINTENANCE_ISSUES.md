# Maintenance issues

Separate from the product punch list (`PRELAUNCH.md`). Items here are about how the project is built and kept healthy.

## M1. The original database migration history is not in the repository

**Found:** 2026-12-13, while building a local test environment.

**What is missing.** Supabase's migration history for the production project (`omkwzccridjngrdrmlqm`) lists 13 migrations that
predate the first migration in the repository (`db/migrations/2026-10-21_stage_a_constraints_and_tenant_fks.sql`):
`initial_schema`, `enable_rls_policies`, `add_subscriptions_table`, `comp_owner_account_subscription`,
`backfill_test1_trial_subscription`, `add_plaid_tables_and_columns`, `add_plaid_needs_reauth`, `add_plaid_transactions`,
`add_expense_categories`, `add_receipt_storage_columns`, `create_waitlist_emails`, `unique_invoice_number_per_user`,
`invoices_due_date`. The live history also lists a dozen small "fix"/"pin" migrations whose SQL may or may not have been folded
into the repository's stage files (for example `stage_b2_revoke_internal_function_execute`, `stage_c3_block_delete_live_payment`,
`stage_d2_fix_expense_paid_from_null_logic`, `stage_f2_fix_match_check_voided`, `stage_g1b_audit_skip_deleted_users`). They have not
been compared one by one. Two of the early migrations (`comp_owner_account_subscription`, `backfill_test1_trial_subscription`)
are data changes for specific accounts and must never be replayed anywhere else.

**Why it matters.** The repository alone cannot rebuild the database. Disaster recovery, new environments and any future change
that needs a clean rebuild depend on someone remembering what ran in production, and the repository migration files and the
live function definitions may have drifted apart without anyone being able to tell.

**Interim mitigation (done).** `db/baseline/reconstructed_2026-12-13/` is a schema-only reconstruction of the live database,
with a 765-entry fingerprint (`PROD_FINGERPRINT.tsv`) that can be re-checked against production at any time. Together with the
migrations dated after 2026-12-13 it can rebuild the structure (not the data). It is preserved for future development and
recovery.

**Recommended permanent fix (not started, needs approval).**
1. Treat the reconstructed baseline as migration 0 for local/test environments; keep it current by regenerating it after every
   production change (`tools/local-db/generate_baseline.py`), re-running `sql/fingerprint.sql` on production.
2. From now on, commit each migration to the repository **before** it is applied, and apply it from that file only.
3. When convenient, adopt the Supabase CLI migration layout (`supabase/migrations`) so history and files cannot diverge, using
   `supabase db pull` for the baseline.
4. One-off audit: compare each live function body with the latest repository definition (the fingerprint plus the generated
   `040_functions.sql` make this a mechanical diff) and note any drift.

**Owner:** Thomas / Claude. **Priority:** medium; becomes high before onboarding anyone else or any restore drill.

## M2. Existing SQL test suites hide failures behind untyped failure messages

**Found:** 2026-12-11, when `ledger_posting.sql` reported `malformed array literal: "FAIL seeding shape"` instead of its real assertion failure.

**What happens.** Many suites collect failures with `failures := failures || 'FAIL something';`. `failures` is a `text[]`, so Postgres reads the bare quoted text as an *array literal* and raises error 22P02 (`malformed array literal`). That only happens when a check fails, which is exactly when a readable message is needed. The suite then aborts with an unrelated error, so the real failure, its expected-versus-actual values, and every check after it are hidden. A passing run is not affected, which is why it went unnoticed. The safe forms are `'FAIL something'::text` or `('FAIL something: ' || detail)`.

**Where (counted 2026-12-11, bare-literal appends only).** ar_views 5, bank_review 11, card_payments 4, equipment_funding 12, interest_income 1, invoice_posting 11, invoice_save 11, ledger_core 12, loans_assets 13, owner_events 8, payments 10, plaid_feed 4, security_privileges 1, stage_e_workflows 22, transfers 8. `ledger_posting.sql` has been corrected (13 messages typed, diagnostics added); `customer_refunds_phase1.sql` already uses typed, detailed messages.

**Risk.** Low to correctness (no check is weakened), medium to diagnosability: a real regression in one of these suites would surface as a confusing array error.

**Recommended fix (not started, needs approval).** Mechanically add `::text` to every bare `failures := failures || '...'` append in those suites (diagnostic-only; no assertion changes), then add expected/actual values to the most important checks as they are touched. A one-line lint (`grep` for `failures := failures || '[^']*'[;[:space:]]` without `::text`) can guard against reintroduction.

**Owner:** Thomas / Claude. **Priority:** low-medium.

## M3. Deleting a user who has a Plaid connection fails (foreign key without cascade) - production account deletion is unverified

**Found:** 2026-12-11, when the local concurrency test's cleanup could not delete its synthetic user.

**Confirmed (local test database, structure identical to production by fingerprint).**
- `plaid_items.user_id` references `auth.users(id)` with **no** `ON DELETE` action (every other user-owned table cascades).
- `bank_accounts` references `plaid_items` by `(plaid_item_id, user_id)`, also with no cascade. `accounts.bank_account_id` is `ON DELETE SET NULL`; `plaid_transactions` and `plaid_staged_accounts` cascade from `plaid_items`.
- Result: a direct `delete from auth.users where id = ...` for a user who has a Plaid item fails with SQLSTATE 23503 (`plaid_items_user_id_fkey`). A direct delete only succeeds after that user's bank accounts and then Plaid items have been removed. The test cleanup now does exactly that, in that order, for its own two synthetic users only.

**NOT verified (do not assume either way).** How the production application deletes an account today: whether a "delete my account" flow, an admin/support procedure, or a Supabase dashboard delete exists; whether it removes Plaid items and bank accounts first; whether it calls Plaid's item-removal API so the connection is actually revoked; and what happens to accounting records (the ledger is immutable by design) and to Stripe subscriptions. Nothing was run against production and no production behaviour was changed.

**Why it matters.** Deleting a user with connected bank accounts (the normal case for a real customer) may fail outright, or may be handled by code I have not reviewed. Either way a half-completed deletion or an unrevoked bank connection is a privacy and data-retention risk.

**PRELAUNCH verification (required before onboarding real customers).**
1. Find the production account-deletion path (app code, admin procedure, dashboard) and read it.
2. On a sandbox user ONLY (never real LFR or TruckTap data): connect a Plaid sandbox bank, then run the deletion path and confirm: the Plaid item is revoked at Plaid, `plaid_items`, `bank_accounts`, transactions and staged accounts are gone, accounting records follow the documented retention rule, and no orphan or error remains.
3. Decide the intended behaviour (cascade vs. explicit ordered deletion procedure) and, only if a schema change is chosen, make it as a separate reviewed migration.

**Owner:** Thomas / Claude. **Priority:** medium now; **high before launch** (account deletion and data-retention commitments).
