# Customer refunds, Phase 1 (database foundation): acceptance closeout report

Prepared 2026-12-23 for the owner's final Phase 1 review. Local, sandbox-only evidence; nothing here has been applied to production. Phases 1 to 3 remain ONE coordinated production release, so Phase 1 is not deployed on its own.

## 1. What Phase 1 is
The customer refunds table and its recording and voiding functions, the `sales_refunds` system account, the append-only `payment_application_history` audit table, `payment_applications.valid_from`, and the guards and checks around them. Forward migration `db/migrations/2026-12-13_customer_refunds_phase1.sql` (md5 eb4a5d364794adfd105319a62d7b91b4) and rollback `db/rollback/2026-12-13_customer_refunds_phase1_rollback.sql` (md5 720536984dde0f3538f82043199e8e4e) were not changed after their last approved edits.

## 2. The six accepted test stages (local PostgreSQL 17, `bcb_local_test`, restricted owner role)

| # | Stage | Accepted run | Result | What it establishes |
|---|---|---|---|---|
| 1 | Baseline (`2-Run-Baseline-Tests.bat`) | 20261211-203131-baseline | 28 PASS, 0 FAIL, 3 NOT RUN | The local database matches the 765-entry production fingerprint and the existing SQL suites behave as in production |
| 2 | Phase 1 forward (`5-Apply-Phase1-And-Test.bat`) | 20261223-184621-phase1 | 32 PASS, 0 FAIL, 1 intentionally NOT RUN (Phase 2 assertions) | Migration applies cleanly (863 fingerprint entries); 90 of 90 dedicated checks; 19 of 19 concurrency checks (over-refund races, payment and invoice interactions, 12-worker stress with exactly 6 of 12 succeeding, concurrent first-time provisioning) |
| 3 | Rollback (`6-Run-Rollback-Test.bat`) | 20261223-192026-rollback (hardened script; 190852 was the first pass) | 68 PASS, 0 FAIL, 1 NOT RUN | Rollback removes Phase 1 and leaves exactly 17 enumerated retained differences; history rows kept and still protected; system accounts still protected; original ledger_posting and security suites pass |
| 4 | Migration refusals (`7-Run-Refusal-Tests.bat`) | 20261223-201324-refusals | 42 PASS, 0 FAIL, 1 expected NOT RUN | See section 3 |
| 5 | Rollback concurrency (`8-Run-Rollback-Concurrency-Test.bat`) | 20261223-201013-rollback-concurrency | 26 PASS, 0 FAIL, 1 expected NOT RUN | Lock timeouts, atomic refusals, diagnostic deadlock, stale-function behaviour, exact re-application (rollback plan section 21) |
| 6 | Harness self-check (`9-Run-Harness-Self-Check.bat`) | 20261223-194420-rollback-concurrency-selfcheck | 6 PASS, 0 FAIL, 0 NOT RUN | The test harness reports unexpected connection loss and uncaught errors as failures, preserves the database and leaves no sessions |

### 2a. Complete history of failed or interrupted attempts (verified against `local-test-results/` and the project documents)
Classification: **test defect** = a wrong or stale expectation or fixture in a test (the product was right); **migration defect** = the forward migration was wrong; **rollback defect** = the rollback script was wrong; **harness defect** = the runner, cleanup or monitoring tooling was wrong; **environment** = operator or machine, no code at fault. No assertion was weakened to make any of them pass; every correction was approved first (the Dec 11 corrections are recorded in `docs/LOCAL_TEST_ENVIRONMENT.md` and `docs/CUSTOMER_REFUNDS_STATUS.md`).

| Run (local-test-results) | Failed at | Classification and cause | Outcome |
|---|---|---|---|
| 20261211-202757-baseline | step 12, `interest_income.sql` ("FAIL feed/activity") | **Test defect:** the repository copy was an earlier draft that expected 1 interest row where 2 exist; the production-validated text had never been saved to the repository | Corrected to the validated text (four documented differences); 20261211-203131-baseline PASS 28, 0 FAIL, 3 NOT RUN |
| 20261211-203701-phase1 | step 05, Phase 1 suite ("You already recorded something that looks like this") | **Test defect:** fixture dates fell inside the 14-day duplicate-warning window | Fixture dates corrected |
| 20261211-210944-phase1 | step 05, five failures (scenario A setup and posting, scenario B posting, collision posting, mismatched match) | **Test defects:** cumulative-balance and contra-sign expectations wrong; an already-linked refund used where an amount mismatch was intended | Expectations corrected |
| 20261211-211842-phase1 | step 01 ("password authentication failed for bcb_test_owner") | **Environment:** password not accepted at the prompt; nothing else ran | Re-run |
| 20261211-211953-phase1 | step 18, regression `ledger_posting.sql` ("FAIL seeding shape") | **Test defect:** the baseline suite expected 9 system accounts; Phase 1 intentionally adds the tenth (`sales_refunds`). Not a migration defect | Count replaced by a full structure check; original suite kept under `tools/local-db/baseline-suites/` |
| 20261211-212437-phase1 | step 31, concurrency script ("an invoice total must be greater than zero") | **Test defect:** zero-amount invoice fixtures | Fixtures corrected |
| 20261211-213010-phase1 | step 31, concurrency script; cleanup failed (users, invoices, payments, 7 refunds, accounts left behind) | **Test defect:** duplicate invoice numbers in fixtures; **harness defect:** cleanup ignored the Plaid foreign key (`plaid_items_user_id_fkey`) and left synthetic records | Fixtures and cleanup corrected |
| 20261211-213543-phase1 | no SUMMARY.txt (interrupted after step 30; stopped by the owner) | **Harness defect:** scenario 8 hung forever (a session held the per-user advisory lock open while the script waited for the other session, which PostgreSQL cannot see as a deadlock). The production locking was correct | Scenario 8 reordered; streaming logs and a 60-second watchdog added (its failure path has never fired) |
| 20261211-233452-phase1 | none | ACCEPTED (32 PASS, 0 FAIL, 1 NOT RUN) for the migration text of that date | Superseded by the revised migration's run below |
| 20261223-184223-phase1 | step 04, applying the revised migration (`relation "public.payment_application_history" does not exist`) | **Migration defect:** the pre-flight referenced the retained history table statically, before it exists on a fresh database. Found only because the revised migration was re-tested | Fixed with dynamic SQL (approved; digest format unchanged) |
| 20261223-184523-phase1 | step 01 (password authentication failed) | **Environment:** as above | Re-run |
| 20261223-184621-phase1 | none | ACCEPTED (32 PASS, 0 FAIL, 1 NOT RUN; 90 of 90 dedicated checks, 19 of 19 concurrency checks) | |
| 20261223-185125-rollback | D1 (`system account "Sales Refunds & Adjustments" cannot be deleted`) | **Rollback defect:** `accounts_guard()` refuses deleting a system account while its user exists, so the rollback could not remove the unused `sales_refunds` account | Fixed with a transaction-scoped, narrowly limited guard exception with restore and signature check (approved); 20261223-190852-rollback PASS (68 checks) |
| 20261223-190852-rollback and 20261223-192026-rollback | none | ACCEPTED; the second ran the hardened script (lock timeout, table locks, journal-activity refusal, quiet-session check): identical 68 PASS | |
| 20261223-192400-rollback-concurrency | crashed after step 3 | **Harness defect:** cleanup terminated idle tracked sessions and the unhandled pg error event (57P01) crashed the runner | Error listeners, identity-verified bounded cleanup and emergency handler added |
| 20261223-193325-rollback-concurrency-selfcheck | SC2 failed, SC3 skipped | **Harness defects:** two child runs shared one results folder (same-second timestamp), the parent stopped at its first failure and skipped the database-preservation check, and a "no unexpected error" assertion could never fail | Atomic unique result folders, independent self-check steps, positive zero-unexpected check; 20261223-194420 PASS (6 of 6) |
| 20261223-194919-rollback-concurrency | B1 (deadlock between the provisioning call and the rollback) | **Test orchestration defect** (the test created its user inside the provisioning transaction) **that exposed a real rollback locking characteristic**: the rollback needs a lock on the authentication users table. The rollback SQL was not changed; the finding became PRELAUNCH item 34. **Harness gap:** B1's atomicity comparisons were skipped by the failure | Users committed first; new B2 (lock on `auth.users`) and diagnostic B3; failed scenarios now run their comparisons after cleanup |
| 20261223-195910-rollback-concurrency | E4 (`auth.users` checksum differed) | **Test defect:** stale baseline; E1 legitimately adds a sixth user | E4 now compares every earlier user row and the exact 35-column record of the new user, and always compares history row by row |
| 20261223-201013-rollback-concurrency | none | ACCEPTED (26 PASS, 0 FAIL, 1 expected NOT RUN) | |
| 20261223-201324-refusals | none | ACCEPTED (42 PASS, 0 FAIL, 1 expected NOT RUN) | |

Totals: **migration defects 1**, **rollback defects 1**, harness defects 5 (hung scenario, cleanup, crash on terminated sessions, self-check folder and skipped check, skipped comparisons after failure), test defects 8 (including the B1 orchestration), environment 2. Each `20261211-…-environment-check` and `20261223-…-environment-check` folder is a 3-check environment verification (all PASS) run before a stage. The revised migration also carried three design revisions before its accepted run (F1/F2 fingerprint and coverage requirements and TRUNCATE protection of the history table); these were requirements, not failures. Separate maintenance findings M1 to M3 are in `docs/MAINTENANCE_ISSUES.md`.

## 3. Migration refusal stage, detailed (run 20261223-201324-refusals)
Method: each odd state is created inside a transaction, the real migration file runs under a savepoint and must fail with the expected message, the schema fingerprint and a checksum of every table must be identical before and after the refused attempt, and the whole transaction is then rolled back and the database must equal its starting state. No constraint or trigger is disabled.
* **Counts (verified against the 43 numbered logs):** A4 to A15 is 12 refusal cases and B4 to B20 is 17, 29 refusal cases in all; the 42 PASS are A1 to A3 (3), A4 to A15 (12), A16 and A17 (2), B1 to B3 (3), B4 to B20 (17) and C1 to C5 (5).
* **Applied-state and partial-state refusals (A4 to A10):** "customer refunds are already applied" (A4); "unexpected partial Phase 1 state" for an existing public function, an internal function with a different signature, a Phase 1 trigger name, bank_matches.customer_refund_id, the journal source type, and an account with system key sales_refunds (A5 to A10).
* **Retained audit structures (A11 to A15):** only one of the two structures present (history table without valid_from, and the reverse); a history table that is not the expected one; stray audit functions with wrong bodies.
* **Rolled-back state with retained history (B4 to B20):** an extra or missing column, a missing index, check, policy, trigger or TRUNCATE guard, row security off, insert granted to signed-in users, TRUNCATE granted to service_role, altered or non-security-definer audit functions, wrong or defaultless valid_from, a stray Phase 1 function with the retained structures otherwise fine, and customer_refunds on top of the retained structures. All refused with the intended reason (most structural cases share one message, "the retained public.payment_application_history is not what this migration creates"; the function and column cases name the function or column). B12 and B13 drop audit triggers only inside rolled-back transactions.
* **Preservation:** in every case the fingerprint and all table checksums were unchanged after the refusal and again after rolling the odd state back (A16, A17 confirm empty tables and the 765-entry baseline).
* **Control (C1 to C5):** re-applying over the intact retained structures succeeds; the fingerprint equals the first application (863 entries, 0 differences) and the history rows are unchanged (C2); history is still protected including TRUNCATE (23 checks, C3); the two seeded users are removed (C4); all 33 public tables and auth.users are empty with Phase 1 applied (C5).
* **Final database state:** Phase 1 applied, every table empty, no test sessions.
* **Documented, deliberately untested branches (NOT RUN):** the migration post-check that retained history rows are unchanged cannot be made to fail without defeating the append-only trigger; the rollback pre-flight branches for a bank-match reference and a customer_refund journal entry are unreachable independently of a refund row; the section 12 check that a new history table starts empty cannot be reached for the same reason; a disabled (rather than dropped) audit trigger is not simulated.

## 4. Remaining limitations (all documented)
1. **Quiet-check window:** a session that starts between the rollback's final quiet check and its commit (microseconds) is not covered and cannot be tested deterministically. The forward-migration guard that would close it is deferred and NOT approved.
2. **The quiet check is a supplementary safeguard only.** It needs a role that can see other sessions (pg_read_all_stats); production visibility is unverified.
3. **B3 alternative outcome unexercised:** in both runs PostgreSQL cancelled the provisioning call and nothing survived. The outcome in which the rollback is cancelled and the new user survives (with its ten-system-key check) has never run. B3 shows safe failure and atomic recovery only, not that a concurrent production rollback is safe.
4. The rollback needs an exclusive lock on the authentication users table (observed locally, B2 and B3); whether the Supabase-managed auth schema permits this in production is unverified.
5. The untested branches listed in section 3.
6. Local evidence only: a local PostgreSQL 17 with a stand-in auth schema, synthetic data, and the sandbox accounting suites; the harness assumes a quiet local machine.
7. Phase 1 limitations recorded in PRELAUNCH item 33 (refunds against partially paid or unpaid invoices and other first-release limits) and the unreviewed accounting policies in items 13 and 32.

## 5. Outstanding prelaunch requirements (PRELAUNCH.md)
* **Item 34 (mandatory before any production rollback):** a written, rehearsed maintenance procedure covering application traffic (not just the frontend), authentication traffic, existing transactions, background jobs and verified connection draining.
* **Item 19 / 33:** the customer refund workflow overall (Phases 2 and 3) and re-review of the first-release limitations.
* **Items 13 and 32:** accounting policy for unapplied payments, credits, overpayments and advances.
* **Items 29 and 30 and 20 and 24:** standalone refund void versus its bank match; backdated corrections in closed periods; vendor refund linking and display.
* **Before production:** re-capture the live function and view definitions and diff them against the rollback text; verify account deletion (M3) against the new system account; the watchdog failure-path test; explicit owner approval for the single coordinated release. Standing constraints stay in force: no public signups, Plaid stays in sandbox, Stripe stays in test mode.

## 6. Prerequisites before Phase 2 starts
1. The owner's explicit approval after this review (nothing in Phase 2 has been written).
2. Phase 2 (reporting and status: net revenue, customer statements, A/R views, invoice and payment status) will be built against `tests/sql/customer_refunds_phase2_reporting.sql`, whose assertions currently fail by design; they must not be weakened.
3. The accepted Phase 1 files above are frozen; any change to them needs a stated reason and re-running the affected stages (all six are cheap to repeat locally).
4. Local test environment must stay as is (reset, then the relevant stage) for Phase 2 verification; production access, paid resources and real LFR data remain off limits.
5. Phase 3 (screens) follows Phase 2; both ship with Phase 1 in one coordinated release only after item 34 and the pre-production verifications above.

## 7. State at closeout
Local database: Phase 1 applied, all tables empty, no test sessions. Nothing committed beyond the earlier local docs commits, nothing pushed, nothing deployed, no production access.

## 8. Owner acceptance
2026-12-23: the owner accepted Customer Refunds Phase 1 for local development and closed all six acceptance stages. Production deployment is NOT approved; Phases 1 to 3 remain one coordinated release; the Phase 1 implementation files are frozen. The resume set for any new session is `docs/PROJECT_STATUS.md`, `docs/DECISIONS.md` and `docs/AGENT_RULES.md`.
