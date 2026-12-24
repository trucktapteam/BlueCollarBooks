# Blue Collar Books (BCB): project status

**Read this first, then `docs/AGENT_RULES.md` and `docs/DECISIONS.md`.** Last updated 2026-12-23 (documentation-only closeout of customer refunds Phase 1). This file points to the authoritative detail; it does not repeat it.

## 1. What BCB is
Plain-language bookkeeping for small blue-collar businesses (trucking and similar). The customer sees plain language only; underneath is a double-entry ledger. Stack: Expo Router static web export, React 19, Supabase (project `omkwzccridjngrdrmlqm`, Postgres 17, row level security), Stripe (TEST mode), Plaid (SANDBOX), Vercel. Repository `trucktapteam/BlueCollarBooks`, branch `main`; local workspace `C:\Users\tdree\OneDrive\Documents\BlueCollarBooks`. The owner, Thomas, is not a developer: he runs the `.bat` files in `tools\local-db` himself and types passwords at hidden prompts.

## 2. Current state (2026-12-23)
* **Production** is sandbox/test only: public signups OFF, Plaid sandbox, Stripe test mode. It holds test data and a sandbox user (`2d9742fc-10cb-4859-a8a8-9b2326a7f30d`). No real company data (including the real LFR company) is in BCB.
* **Ledger, invoices, payments, bank feed, loans, owner events, interest income, account selection**: built and accepted through the staged work in `docs/STAGE_*_REPORT.md`, `docs/ACCOUNTING_AUDIT_AND_PLAN.md`, `docs/PLAID_ACCOUNT_SELECT.md` and the live sandbox acceptance tests in `docs/ACCEPTANCE_BASELINE.md` (tests 1 to 12).
* **Customer refunds (punch-list item 19)** is in three phases that ship as ONE coordinated production release:
  * **Phase 1, database foundation: ACCEPTED FOR LOCAL DEVELOPMENT (owner, 2026-12-23).** All six local test stages are closed. **The Phase 1 implementation files are FROZEN** (see section 5).
  * **Phase 2, reporting and status (net revenue, customer statements, A/R views, invoice and payment status): NOT STARTED.** Its assertions are in `tests/sql/customer_refunds_phase2_reporting.sql` and fail by design until Phase 2 exists; they must never be weakened.
  * **Phase 3, screens (record a refund, refund history, undo): NOT STARTED.**
* **Nothing is deployed.** Phase 1 has never been applied to production. **Production deployment is NOT approved.**
* **Local database** (`bcb_local_test`): Phase 1 applied, every table empty, no test sessions. Any new test stage starts with `3-Reset-Database.bat`.
* **Git (updated 2026-12-23):** all Phase 1 work is committed on the branch `feature/customer-refunds` in three commits (`6287c36` db migration, rollback and tests; `561868a` local test tooling and schema-only baseline; `29b8ec8` documentation), on top of the 14 earlier documentation commits. **The owner pushed `feature/customer-refunds` to GitHub at `29b8ec8`.** Local `main` is still at `8d35b16` and has NOT been pushed or merged; `origin/main` is still at `b1d1012`. Nothing may be merged into `main` or pushed to `main` without the owner's explicit approval (see "Deployment safeguards" below).
* **Deployment safeguards (owner's manual review after the push; reported to the AI, not independently verified by it, because the BCB Vercel project could not be found through the AI's connector):**
  * Vercel BCB project, Ignored Build Step changed from Automatic to **Only build production**, so a push to a non-production branch such as `feature/customer-refunds` does not build or preview-deploy.
  * The Supabase BCB GitHub integration is **not connected**, and the Supabase Vercel integration is **not installed**, so nothing in the repository (including `db/migrations`) can be applied to the database automatically. Migrations remain manual and need the owner's explicit approval.
  * Post-push Vercel inspection shows the **existing production deployment is still `b1d1012` from December 10.** The push caused no deployment.
  * **These safeguards do not protect `main`.** A push or merge to `main` is the production branch and is expected to build and deploy to production. Keep it blocked until the owner approves a release.

## 3. Accepted milestones
| Milestone | Evidence |
|---|---|
| Ledger foundation and staged build (A to G) | `docs/STAGE_A_REPORT.md` to `STAGE_G_REPORT.md`, `docs/ACCOUNTING_AUDIT_AND_PLAN.md` |
| Live sandbox acceptance tests 1 to 12 (invoice, payment, bank match, loan, owner draw and undo, void, edit, owner contribution, new bank opening balance, vendor purchase, vendor refund and undo, re-record) | `docs/ACCEPTANCE_BASELINE.md` |
| Account selection layer | `docs/PLAID_ACCOUNT_SELECT.md` (verified items and unverified items are listed in `docs/PRELAUNCH.md`) |
| Local test environment (free local PostgreSQL 17, schema-only reconstruction of production, 765-entry fingerprint) | `docs/LOCAL_TEST_ENVIRONMENT.md`, `tools/local-db/README.md`, `db/baseline/` |
| Customer refunds Phase 1, six local stages | `docs/CUSTOMER_REFUNDS_PHASE1_CLOSEOUT.md` (run ids, results, complete failed-attempt history, limitations); detail in `docs/CUSTOMER_REFUNDS_STATUS.md` and `docs/CUSTOMER_REFUNDS_ROLLBACK_TEST_PLAN.md` |

The six Phase 1 stages (all run on the local test database only): baseline `20261211-203131-baseline`; forward `20261223-184621-phase1`; rollback `20261223-192026-rollback`; migration refusals `20261223-201324-refusals` (29 refusal cases); rollback concurrency `20261223-201013-rollback-concurrency`; harness self-check `20261223-194420-rollback-concurrency-selfcheck`.

## 4. Outstanding work
Phase 1 limitations that remain open (all documented in the closeout report and `docs/PRELAUNCH.md`):
1. **Mandatory production maintenance procedure** (PRELAUNCH item 34) is NOT written or rehearsed. It must cover application traffic (not just the frontend), authentication traffic, existing transactions, background jobs and verified connection draining. Without it no production rollback may be attempted.
2. **Unverified production compatibility.** All evidence is local: PostgreSQL 17 with a stand-in authentication schema, synthetic data. Unverified for the real Supabase project: whether the production rollback role can see other sessions (the quiet-session check needs it), whether the Supabase-managed `auth` schema permits the lock the rollback takes on the users table, and live function and view definitions matching the ones the rollback restores (they must be re-captured and diffed before any production use).
3. **Quiet-check window.** A session starting in the microseconds between the rollback's final quiet check and its commit is not covered and cannot be tested deterministically. The forward-migration guard that would close it is DEFERRED and NOT approved.
4. **Unexercised alternative B3 outcome.** In both runs of the overlapping-transaction diagnostic PostgreSQL cancelled the provisioning call and nothing survived. The outcome where the rollback is cancelled and the new user survives has never run. B3 shows safe failure and atomic recovery only; it does not show that a rollback concurrent with live traffic is safe.
5. **Untested branches (recorded as NOT RUN, deliberately):** the migration's check that retained history rows are unchanged; the rollback pre-flight branches for a bank-match reference and a customer-refund journal entry; the check that a new history table starts empty; a disabled (not dropped) audit trigger.
6. **Watchdog failure path** of the concurrency runner has never fired (only its quiet path is proven).
7. **Pending accounting policies and release limitations** (PRELAUNCH items 13, 32, 33): unapplied payments, customer credits, overpayments and advance payments; refunds against partially paid or unpaid invoices unsupported; no credit notes; no sales tax in refunds; refunds only from cash or bank asset accounts; void-and-re-record only (original dates, item 30); payments and invoices with active refunds locked; application history before the history table existed cannot be reconstructed.
8. **Other prelaunch items:** `docs/PRELAUNCH.md` items 1 to 34 (for example 19 customer refund workflow, 20 and 24 and 25 vendor refund display and export, 29 and 30 standalone refund void and backdated corrections). `docs/MAINTENANCE_ISSUES.md`: M1 original migration history missing from the repository, M2 untyped failure messages in older SQL suites, M3 deleting a user with a Plaid connection fails (production account deletion unverified).
9. A stale reference: the migration header mentions `docs/CUSTOMER_REFUNDS_PHASE1.md`, which does not exist. The migration is frozen; do not edit it for this. The authoritative documents are the three `docs/CUSTOMER_REFUNDS_*` files.

## 5. Frozen files (Phase 1)
`db/migrations/2026-12-13_customer_refunds_phase1.sql` (md5 `eb4a5d364794adfd105319a62d7b91b4`), `db/rollback/2026-12-13_customer_refunds_phase1_rollback.sql` (md5 `720536984dde0f3538f82043199e8e4e`), `tests/sql/customer_refunds_phase1.sql`, `tests/concurrency/customer_refunds_concurrency.mjs`, and the accepted test tooling under `tools/local-db/`. Changing any of them needs the owner's explicit approval, a stated reason, and re-running the affected stages. Phase 2 may add NEW files (new migration, new tests); it may not silently alter these.

## 6. Exact next step
**The next authorized activity is Phase 2 READ-ONLY PLANNING, pending the owner's explicit approval to begin it.** Until that approval is given, nothing in Phase 2 may be started, including planning. When approved, the planning is read-only: read `tests/sql/customer_refunds_phase2_reporting.sql` and the Phase 1 functions it depends on, then give the owner a written design (affected views and functions, how refunds enter net revenue, customer statements, A/R and status, cash-basis default and accrual option, rollback plan, test plan) and STOP for review. No code, migration, database access or test run is part of that planning. The design must not decide the unresolved policies on unapplied payments, advances, customer credits, overpayments and their refunds (`docs/DECISIONS.md` section 3); it must list them as questions for the owner. Also available to the owner at any time: starting the production maintenance procedure (PRELAUNCH item 34) or any other prelaunch item.

## 7. Release blockers (the single coordinated release of Phases 1 to 3 cannot ship until ALL are done)
1. Phase 2 and Phase 3 built, tested locally (Phase 2 assertions passing unweakened), reviewed and accepted by the owner.
2. A live sandbox acceptance test of the whole customer refund workflow, approved before it starts and scoped to the sandbox user (`docs/ACCEPTANCE_BASELINE.md` rules).
3. The production maintenance procedure (PRELAUNCH item 34) written, rehearsed and verified, including how to apply and, if needed, roll back.
4. Production compatibility verified: live definitions re-captured and diffed against the rollback text; session visibility and the `auth` schema lock behaviour checked in a safe way; account deletion (M3) verified against the new system account.
5. The accounting policies and release limitations in items 13, 32 and 33 re-reviewed and decided by the owner.
6. Watchdog failure-path test, or a written decision that it is not needed.
7. The owner's explicit written approval of deployment. Standing constraints stay in force until separately lifted by the owner: no public signups, Plaid stays sandbox, Stripe stays test mode.
