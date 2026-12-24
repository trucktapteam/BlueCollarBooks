# Customer refunds: status and test record

Punch-list item 19 in `docs/PRELAUNCH.md`. Phases 1, 2 and 3 are ONE coordinated production release. **Nothing has been applied to
production**, and no production database, TruckTap data or real LFR record was used for any test below.

## Where things stand (updated 2026-12-23; the Phase 1 closeout is in `docs/CUSTOMER_REFUNDS_PHASE1_CLOSEOUT.md`; current overall status in `docs/PROJECT_STATUS.md`)

| Piece | State |
| --- | --- |
| Phase 1: database foundation (migration, rollback script, SQL tests, concurrency tests) | **ACCEPTED FOR LOCAL DEVELOPMENT by the owner (2026-12-23). Files FROZEN.** All six local test stages closed |
| Phase 1 forward testing (original and revised migration) | PASSED: `20261211-233452-phase1` (original text) and `20261223-184621-phase1` (revised migration, 32 PASS, 0 FAIL, 1 NOT RUN) |
| Migration refusal tests (`--stage refusals`) | **PASSED 2026-12-23** (`20261223-201324-refusals`: 42 PASS, 0 FAIL, 1 expected NOT RUN; 29 refusal cases) |
| Phase 1 rollback testing | **PASSED** (`20261223-192026-rollback`, hardened script: 68 PASS, 0 FAIL, 1 NOT RUN) |
| Rollback concurrency | **PASSED and closed** (`20261223-201013-rollback-concurrency`: 26 PASS, 0 FAIL, 1 expected NOT RUN) |
| Harness self-check | **PASSED** (`20261223-194420-rollback-concurrency-selfcheck`: 6 of 6) |
| Concurrency watchdog, failure path | **PENDING.** Only the normal path is proven: the watchdog never fired |
| Phase 2: reporting and status (net revenue, customer statements, A/R views, invoice and payment status) | **NOT STARTED.** Its assertions exist in `tests/sql/customer_refunds_phase2_reporting.sql` and are intentionally NOT RUN (they fail by design until Phase 2 exists; they are not weakened) |
| Phase 3: screens (record a refund, refund history, undo) | **NOT STARTED** |
| Production | **Not deployed. Deployment is NOT approved.** Phases 1 to 3 are one coordinated release, and the production maintenance procedure (PRELAUNCH 34) is a mandatory outstanding requirement |

All files are still uncommitted local changes. Nothing has been pushed.

## Phase 1 forward testing: ACCEPTED

Run `local-test-results/20261211-233452-phase1/` (finished 2026-12-11 23:35 local time, local PostgreSQL 17, database
`bcb_local_test`, restricted role `bcb_test_owner`): **32 PASS, 0 FAIL, 1 intentionally NOT RUN** (Phase 2 assertions).

| Step | Result |
| --- | --- |
| 01-03 safety checks, fingerprint 765/765 before applying, all tables empty before applying | PASS |
| 04 Phase 1 migration applied in one transaction | PASS |
| 05 `customer_refunds_phase1.sql` | PASS, **90 of 90 checks** (accounting scenarios A/B/C, caps, dates, ownership, eligibility, name collision, guards, bank matching and undo, atomic failure, application history, privileges, final deferred checks) |
| 06 `security_privileges.sql` (current, includes `record_customer_refund` and `void_customer_refund`) | PASS, 27 groups |
| 07-30 the 24 existing SQL suites re-run after the migration | PASS (account_selection 23, ar_views 14, audit_log 15, bank_review 97, card_payments 30, earlier_transactions 12, equipment_funding 84, interest_income 34, invoice_posting 21, invoice_save 12, ledger_core 43, ledger_posting 42, loans_assets 98, money_activity 11, owner_events 51, payment_allocation 18, payments 49, plaid_feed 40, rate_limits 13, reconciliation 16, relink_bank_account 22, stage_e_workflows 109, tenant_isolation 39, transfers 42). With step 06 that is the 25 existing regression suites |
| 31 `customer_refunds_concurrency.mjs` | PASS, **19 of 19 checks across 10 of 10 scenarios**: REPEATABLE READ refused (55000); two competing over-refunds (exactly one wins, loser gets 23514, second session really waited); two payments on one invoice; refund vs `void_payment` (both orders); refund vs `update_payment`; refund vs `apply_payment_to_invoices`; refund vs invoice edit and return-to-Draft (both orders); 12-worker stress (exactly 6 of 12 succeed, only 23514 failures, no deadlock or serialization errors); concurrent first-time provisioning with a name collision (one system account; statements finished 2 ms and 411 ms in, i.e. real lock contention); every journal entry created balances |
| 32 independent check that the concurrency run cleaned up (all 33 public tables and `auth.users` empty) | PASS |
| 33 Phase 2 reporting assertions | NOT RUN, by design |

What this does and does not prove. It proves the Phase 1 database objects behave correctly, including under real concurrent
sessions, against a schema-only reconstruction of production (fingerprint-checked, 765 of 765 entries) running behind a small
authentication shim. It does **not** prove anything about the production Supabase project itself, about the application screens,
or about the rollback script. The shim-versus-Supabase differences are listed in `tools/local-db/README.md`.

### What it took to get here (test and tooling corrections, all documented)
Before this run the suites and tools were corrected, with evidence for each, and never by weakening an assertion: the interest
income suite (stale draft), the Phase 1 suite (fixture dates inside the 14-day duplicate window; cumulative-balance and contra-sign
expectations; an already-linked refund used where an amount mismatch was intended), `ledger_posting.sql` (system-account count 9 to 10,
now a full structure check), and the concurrency script (zero-amount invoice fixtures, duplicate invoice numbers, cleanup that
ignored the Plaid foreign key, and a harness deadlock in the provisioning scenario). See `docs/LOCAL_TEST_ENVIRONMENT.md` and
`docs/MAINTENANCE_ISSUES.md` (M1 missing migration history, M2 untyped failure messages in older suites, M3 deleting a user who has a
Plaid connection). No migration or application change was needed to get these tests to pass.

## Still open for Phase 1
0. DONE 2026-12-23: fresh forward run of the revised migration accepted (`20261223-184621-phase1`). The run `20261211-233452-phase1` covers the PREVIOUS migration text only.
1. Rollback testing: PASSED 2026-12-23 (decision pending on the proposed accounts table lock). Then the migration refusal tests (`7-Run-Refusal-Tests.bat`, from a reset database, needs approval).
2. Exercise the watchdog's failure path once, deliberately, on the local database only.
3. Prelaunch verification of production account deletion for users with connected banks (MAINTENANCE_ISSUES M3).

## 2026-12-23: revised Phase 1 forward testing ACCEPTED (after one failed attempt)

**Failed attempt, kept for the record.** Run `20261223-184223-phase1`: 3 PASS, 1 FAIL, 29 NOT RUN. Step 04 (apply the revised migration) failed with
`relation "public.payment_application_history" does not exist` (PL/pgSQL line 62 of the pre-flight block). Root cause: the pre-flight read the digest of the
retained history rows with `case when hist then (select ... from public.payment_application_history) else 'none' end`. PL/pgSQL resolves table names when it
plans a statement, so the reference failed on a fresh installation before the `CASE` was evaluated. It was a defect in the new retained-history check, not in
the retained-structure logic. The migration is a single implicit transaction, so it changed nothing; the next run's steps 01 to 03 confirmed the original baseline (765/765, no
residual data). Resolution (approved): the digest is read with dynamic SQL only when the table exists (`execute ... into digest`), same `count:md5` / `none` format, no other
change; every other reference to the history table and `valid_from` was checked and none is evaluated before creation. This also removes the same failure from refusal cases A14 and A15.

**Accepted run.** `local-test-results/20261223-184621-phase1/` (finished 18:46 local time): **32 PASS, 0 FAIL, 1 intentionally NOT RUN** (Phase 2 assertions).
Logs reviewed in full:

| Step | Result |
| --- | --- |
| 01-03 safety checks, fingerprint 765/765, all tables empty | PASS (this is the confirmation that the failed attempt left the baseline intact) |
| 04 revised migration applied (one transaction) | PASS |
| 05 `customer_refunds_phase1.sql` | PASS, **90 of 90 checks** (the dedicated accounting assertion count, unchanged) |
| 06 `security_privileges.sql` | PASS, 27 groups |
| 07-30 the 24 existing SQL suites | PASS; counts identical to the earlier accepted run (account_selection 23, ar_views 14, audit_log 15, bank_review 97, card_payments 30, earlier_transactions 12, equipment_funding 84, interest_income 34, invoice_posting 21, invoice_save 12, ledger_core 43, ledger_posting 42, loans_assets 98, money_activity 11, owner_events 51, payment_allocation 18, payments 49, plaid_feed 40, rate_limits 13, reconciliation 16, relink_bank_account 22, stage_e_workflows 109, tenant_isolation 39, transfers 42) |
| 31 concurrency script | PASS, **19 of 19 checks, 10 of 10 scenarios**; stress: exactly 6 of 12 concurrent refunds succeeded and 6 were limit refusals (23514), no deadlock or serialization error; provisioning contention shown (statements finished after 2 ms and 405 ms with a 400 ms lock hold); every journal entry created by the run balances |
| 32 cleanup and independent residual check | PASS (33 public tables and `auth.users` empty) |
| 33 Phase 2 reporting assertions | NOT RUN, by design |

No assertion, suite or test was changed for this run. The local database is left in the migrated (Phase 1 applied), empty state.
Not proven by this run: rollback behaviour, re-application over retained structures, the TRUNCATE guard under test (the retained-object checks and protection suite run in the rollback stage), and migration refusal behaviour.
Next, and only with separate approval: reset, then `6-Run-Rollback-Test.bat`; then, with another approval, reset and `7-Run-Refusal-Tests.bat`.

## 2026-12-23: first rollback attempt failed; correction written, not run
Run `20261223-185125-rollback`: 7 PASS, 1 FAIL, 54 NOT RUN. Steps A1-C2 passed; D1 failed because the rollback's delete of the unused `sales_refunds` account was refused by the existing `accounts_guard` protection (it forbids deleting system accounts while the user exists). The failed rollback was atomic and left Phase 1 applied with the committed test users. Correction (approved, unexecuted): a transaction-scoped, narrowly limited exception inside the rollback script with row locks, explicit refusal on journal activity, a generic foreign-key reference scan, and a verified exact restore of the guard; the original `ledger_posting.sql` is preserved for post-rollback regression; new steps C3, E5, E6, F6, H3, I2 (original), J5, J6. Full detail, locking strategy and limits: `docs/CUSTOMER_REFUNDS_ROLLBACK_TEST_PLAN.md` section 11. The migration is unchanged, so the accepted forward run stands. Rollback testing must be repeated from a reset database.

## 2026-12-23: rollback testing PASSED on retry
Run `20261223-190852-rollback`: **68 PASS, 0 FAIL, 1 expected NOT RUN.** Verified from the full logs: 765/765 baseline before; after each rollback exactly the 17 enumerated retained differences and no others (including both history triggers and functions); fingerprints after the first application, the re-application and the second re-application are identical (863 entries); 4 history rows preserved identical and protected against owner, service_role and app roles including TRUNCATE (23 checks, twice); the unused `sales_refunds` accounts removed and the user-created same-name account and all other accounts unchanged; the journal-activity refusal changed nothing; the original account guard and privileges restored and ordinary system-account deletion still refused (after each rollback and re-application); regression counts identical (24 existing suites; original `security_privileges` 25 groups; original `ledger_posting` 39 checks after rollback; Phase 1 suite 90 of 90 and current `security_privileges` 27 groups after re-application); active and voided refunds both refuse the rollback with 863 fingerprint entries and 34 tables unchanged; the run ended with Phase 1 applied and all tables empty. Details: rollback plan section 12.
**Open item:** another session could still commit a new `sales_refunds` account after the rollback's final check and before its commit (the row locks do not cover inserts); a table-level `lock table public.accounts in share row exclusive mode` is proposed, needing approval and a re-run of the rollback stage. The migration refusal stage has not been run.

## 2026-12-23: rollback concurrency hardening written, not run
Functional rollback results accepted. Added to the rollback script: transaction-local lock timeout, `customer_refunds` and `accounts` table locks before any check, and a final quiet-system check that refuses if any other session is busy. New stage `rollback-concurrency` (`8-Run-Rollback-Concurrency-Test.bat`) with deterministic lock-timeout, provisioning-in-progress, provisioning-while-locked, blocked-call and stale-function-probe scenarios. Finding: a session already inside the Phase 1 seeding function can resume after a rollback commits and create a `sales_refunds` account; the table lock alone does not prevent it. Mitigated by the quiet check plus a required quiet period; a microsecond window remains. Proposed, awaiting separate approval: a `to_regclass('public.customer_refunds')` guard in the forward migration's seeding function. Details: rollback plan section 13. Forward migration unchanged; the 68-check rollback stage unchanged.

## 2026-12-23: operating requirements for rollback (accepted) and next step
Quiescing application traffic before an authorized rollback is a required condition. The quiet-session check is only a supplementary safeguard; a production rollback needs a verified maintenance procedure (block new transactions, drain existing ones), which does not exist yet. Production session visibility and maintenance procedures are unverified. The forward-migration guard is deferred (not approved, not established as a complete solution); the forward migration is unchanged. Next: reset, then re-run the standard rollback stage and verify the 68 checks, then stop for independent review before the concurrency stage. Details: rollback plan section 14.

## 2026-12-23: hardened rollback re-run PASSED
Run `20261223-192026-rollback`: **68 PASS, 0 FAIL, 1 documented NOT RUN.** Compared log by log with `20261223-190852-rollback`: identical apart from timings, so all assertion counts, fingerprints, history, account protections and regression results are unchanged. Both rollbacks completed with the new locks and quiet-session check; active and voided refund refusals stayed atomic; the database ended empty with Phase 1 applied. Not yet shown: behaviour under contention (concurrency stage, written, not run), the refusal stage (written, not run), the production maintenance procedure (does not exist), or the deferred forward-migration guard. Next (each needs approval): reset, then `8-Run-Rollback-Concurrency-Test.bat`; later reset and `7-Run-Refusal-Tests.bat`. Details: rollback plan section 15.

## 2026-12-23: first rollback-concurrency run failed in the test harness; correction written, not run
Run `20261223-192400-rollback-concurrency`: steps 0-3 passed, then Node crashed on an unhandled connection error (57P01) raised by the stage's own cleanup, which terminated already-idle test sessions that had no error listener. Not a database or rollback-script problem; scenarios A1-G2 have not yet produced results. Correction (approved, unexecuted): connection error listeners on every connection, unexpected errors fail the run, identity-checked termination of tracked busy sessions only, bounded and verified cleanup, result recorded before cleanup, non-reentrant bounded emergency handler, "INCOMPLETE" marker so no stale latest result, and a separate harness self-check (`9-Run-Harness-Self-Check.bat`). Forward migration and rollback SQL unchanged. Details: rollback plan section 16. Next (each needs approval): the self-check (no reset needed), then reset and `8-Run-Rollback-Concurrency-Test.bat`.

## 2026-12-23: first harness self-check failed; corrected, not run
Run `20261223-193325-rollback-concurrency-selfcheck`: SC2 failed because both child runs shared one results folder (same-second timestamp, non-exclusive folder creation) and SC2 read the other child's log; SC3 was skipped because the parent stopped at the first failure; the SC2 "no unexpected error" assertion could not have detected a real misclassification. The harness itself classified terminations correctly. Correction written (atomic unique run folders in the shared Report, independent self-check steps with SC3 always attempted, an unexpected-error count in the emergency cleanup, evidence ownership checks). Not run. Details: rollback plan section 17. Next (each needs approval): re-run `9-Run-Harness-Self-Check.bat` (no reset), then reset and `8-Run-Rollback-Concurrency-Test.bat`.

## 2026-12-23: harness self-check ACCEPTED
Run `20261223-194420-rollback-concurrency-selfcheck`: 6 PASS, 0 FAIL, verdict PASS. Separate folders (second child got `-2`), both deliberate failures reported with exit 1, zero unexpected errors in the rejection child, database identical before and after (863 fingerprint entries, 34 tables), no sessions left, LATEST-SUMMARY identical to the parent summary. Details: rollback plan section 18. Next, on separate approval: reset, then the rollback-concurrency acceptance stage.

## 2026-12-23: rollback-concurrency run 1 failed at B1; corrections written, not run
Run `20261223-194919-rollback-concurrency`: A1 to A3 PASS; B1 failed with a deadlock between the provisioning session and the rollback (reconstructed as a HYPOTHESIS: the provisioning session held a lock on the auth users table because the test created the user inside its transaction, and the rollback's DROP TABLE of customer_refunds is believed to need a lock on that table). B1's atomicity comparisons did not run. Corrections (test code only): users committed first (step 3b), new B2 (lock on auth.users, 55P03), new diagnostic B3 (original overlap, no required victim, nothing partial), and post-failure verification for failed scenarios. Production requirement (PRELAUNCH 34) widened to application traffic, authentication traffic, existing transactions, background jobs and verified draining. Details: rollback plan section 19. Not run; each run still needs approval and a fresh reset.

## 2026-12-23: rollback-concurrency run 2 (18 PASS, 1 FAIL); E4 correction written, not run
A1 to E3 passed with real lock evidence (B2 confirmed the auth.users lock; B3 confirmed the deadlock cycle with pg_locks: the provisioning call was cancelled, nothing survived; the alternative B3 outcome was not exercised). E4 failed on a stale test baseline (the E1 user, d1, legitimately added a sixth auth.users row); all other tables matched. Correction: row-by-row auth.users check against rows captured just before E1 plus the intended d1 record, history compared row by row always. Details: rollback plan section 20. Database left rolled back with synthetic users present; fresh reset required before any rerun.

## 2026-12-23: rollback-concurrency acceptance run ACCEPTED
Run `20261223-201013-rollback-concurrency`: 26 PASS, 0 FAIL, 1 expected NOT RUN (the documented microsecond limit). Lock timeouts (55P03 at about 2 s, 2 s, late, and 3 s on auth.users), atomic refusals (B1, C1), the diagnostic deadlock (provisioning call cancelled with 40P01, rollback refused, nothing survived; the alternative outcome still unexercised), stale-function behaviour (D1), successful rollback with exactly 17 retained differences (E2), complete E4 comparisons (32 tables by checksum, 4 history rows row by row, 5 earlier user rows unchanged plus the exact 35-column d1 record), history and system-account protection (E5, E6), exact re-application (F1 to F3, 863 entries, 0 differences), all 6 synthetic users removed and an empty database (G1, G2), no sessions left. This does NOT make a concurrent production rollback safe: the maintenance procedure (PRELAUNCH 34) stays mandatory and outstanding, and the documented concurrency limitation stands. Details: rollback plan section 21. Next, only on separate approval: reset, then the migration refusal stage (`7-Run-Refusal-Tests.bat`).

## 2026-12-23: migration refusal stage ACCEPTED; Phase 1 closeout report prepared
Run `20261223-201324-refusals`: 42 PASS, 0 FAIL, 1 expected NOT RUN. All refusals had their intended reasons with schema and data unchanged; control re-application matched the first fingerprint exactly; database left with Phase 1 applied and all tables empty. All six local test stages are now accepted (baseline, Phase 1 forward, rollback, refusals, rollback concurrency, harness self-check). Closeout report: `docs/CUSTOMER_REFUNDS_PHASE1_CLOSEOUT.md`. Phase 2 and 3 are NOT started and wait for the owner's approval; the production maintenance procedure (PRELAUNCH 34), the quiet-check window and the unexercised alternative B3 outcome remain open limitations.

## Stopping point: end of day 2026-12-11
Approved for local testing (not yet run): the F1/F2 migration and rollback revisions, the TRUNCATE protection on `payment_application_history`, retained-object verification, and the migration refusal tests (including B12 and B13, which drop the audit triggers inside always-rolled-back local transactions; approved because their absence is the condition tested). Approval is "in principle, pending successful execution".

Nothing has been executed since the accepted run `20261211-233452-phase1`, which covers the PREVIOUS migration text only. The local database is still in that earlier migrated, empty state. No commits, pushes, deployments, production access or Phase 2 work.

Tomorrow's order. Each stage needs its own approval, and results are reviewed before the next is authorized:
1. Reset (`3-Reset-Database.bat`), then `5-Apply-Phase1-And-Test.bat` (revised forward run). Review.
2. After approval: reset, then `6-Run-Rollback-Test.bat`. Review.
3. After approval: reset, then `7-Run-Refusal-Tests.bat`. Review.

Documented limits to remember: history protection does not stop a role that can alter the schema (see the rollback plan); four refusal paths are untestable without defeating protections (rollback plan, section 9).
