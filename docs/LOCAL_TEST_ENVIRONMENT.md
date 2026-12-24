# Local test environment: setup record and baseline results

Free local PostgreSQL 17 test database on the developer's Windows computer (`tools/local-db/`, README there). Synthetic data
only; never connected to Supabase, Plaid, Stripe, TruckTap or the real LFR company.

## 2026-12-11: baseline established (before the customer refund migration)

| Run | Result |
| --- | --- |
| Setup / environment check (`20261211-202700-environment-check`) | PASS 3/3: local host + database name + environment marker; 765 of 765 production fingerprint entries match (0 differences); auth shim behaviour (16 checks) |
| First baseline run (`20261211-202757-baseline`) | Stopped at step 12, `interest_income.sql`: `FAIL feed/activity` (cause below). Steps 1 to 11 passed |
| Second baseline run, after the one-file test correction (`20261211-203131-baseline`) | **PASS 28, FAIL 0, NOT RUN 3** (the 3 are the Phase 1 migration, the Phase 1 suite and the Phase 2 assertions, deliberately not run) |

Second run in detail: safety checks; fingerprint (765/765, 0 unexpected differences); auth shim (16 checks); the ORIGINAL
`security_privileges` suite (25 groups); and all 24 other existing SQL suites, each ending in its forced rollback:
account_selection 23 checks, ar_views 14, audit_log 15, bank_review 97, card_payments 30, earlier_transactions 12,
equipment_funding 84, interest_income 34, invoice_posting 21, invoice_save 12, ledger_core 43, ledger_posting 39,
loans_assets 98, money_activity 11, owner_events 51, payment_allocation 18, payments 49, plaid_feed 40, rate_limits 13,
reconciliation 16, relink_bank_account 22, stage_e_workflows 109, tenant_isolation 39, transfers 42.
(`tests/sql/` holds 27 files: these 25 existing suites plus the two customer refund files, which are not part of the baseline.)

The environment is also checked for being clean: every suite ends by raising a rollback, and the runner now includes
`tools/local-db/sql/residual_check.sql` (all public tables and `auth.users` must be empty) before applying Phase 1 and after the
concurrency test.

## The interest income test correction

`tests/sql/interest_income.sql` in the repository was an earlier draft of the suite, not the version that passed on production.
It asserted that exactly 1 bank-linked interest row existed in `money_activity` after two (Savings `i1` and Checking `ichk`) had
been recorded, so it could not pass in any database. Evidence: five runs of this suite are in the 2026-12-11 session
transcript, the last one `ROLLED BACK - ALL PASS (34 checks)` with the count expected to be **2**; the repository file has a single
commit (`b1d1012`) and never received those edits.

Corrected (approved) by applying exactly four documented differences, bringing the file to the production-validated text:
the count is 2; the checking-interest block (`ichk`) comes after the Savings reconciliation and "linked" checks; the Savings
reconciliation assertion also requires books balance 10422 and bank balance 10622; and the diagnostic values are printed again on
failure messages for side effects, dashboard, checking interest and reconciliation. Compared with the validated version, ignoring
comments and whitespace, the file is identical; the number of PASS assertions is unchanged (25 lines, 34 checks at run time);
nothing was removed or loosened. No application code, baseline, shim or other suite was changed.

**Lesson (maintenance):** a suite that passes in a one-off run must be saved to the repository before the run counts. See also
`docs/MAINTENANCE_ISSUES.md` M1.

## Concurrency test harness: confirmed defect and corrections (2026-12-11)

**Confirmed defect (scenario 8, concurrent first-time provisioning).** The script issued two `seed_chart_of_accounts` calls on two sessions inside open transactions, then waited for BOTH statements before committing either. The function takes a per-user advisory lock (`pg_advisory_xact_lock`) that is held until the transaction ends, so the session that won the lock stayed open while the other waited for it, and the harness waited for the other before committing the first. PostgreSQL cannot see that as a deadlock (the holder is an idle client), so the run hung indefinitely. A read-only snapshot of the live run showed exactly this: one session `idle in transaction` holding a granted advisory lock whose last query was `seed_chart_of_accounts`, and a second session `active`, waiting on `Lock`/`advisory`, blocked by it. The advisory locking itself behaved correctly; the production locking mechanism was not changed.

**Corrections (tests and tooling only).**
1. Scenario 8: both seeds are still started back to back, so they genuinely run at the same time and contend for the lock. Each session now commits (or rolls back) as soon as its OWN statement finishes, after a short 400 ms lock-hold so the second session is demonstrably blocked. The assertion is unchanged; an informational line prints how long each statement took.
2. Streaming log: the numbered log for the concurrency step now exists from the moment the step starts and is appended to as output arrives (`RESULT: RUNNING` until it ends), so output survives an interrupted run. Scenario starts, check results, INFO and final lines are echoed to the console as they happen. When the step ends the same file is rewritten with the final result and the complete output.
3. Watchdog: if the script prints nothing for 60 seconds, the runner (a) records the last scenario reached, (b) captures a lock snapshot (sessions, blocking relationships, advisory locks) before touching anything, (c) cancels the running statements of the script's own sessions only (database `bcb_local_test`, role `bcb_test_owner`, application name `bcb-concurrency-test`), (d) waits 30 s for the script to finish its own cleanup, then ends its remaining test sessions, waits 10 s, and finally stops the script process, (e) reports any synthetic records that remain for the two test users, and (f) reports the step as FAILED. Every wait is bounded. A watchdog timeout is never reported as a pass. The diagnostic connections re-verify host, database name and environment marker, and no password or connection string is printed.

## 2026-12-11: Phase 1 forward testing accepted

Run `20261211-233452-phase1`: **32 PASS, 0 FAIL, 1 intentionally NOT RUN.** Customer refund suite 90/90 checks; `security_privileges` 27 groups;
all 24 existing SQL suites re-run after the migration (25 existing regression suites with `security_privileges`); concurrency script 19/19 checks across 10/10
scenarios, including the 12-worker stress test and concurrent provisioning with demonstrated lock contention; every concurrency-generated journal entry
balances; synthetic-data cleanup passed; the independent all-tables-empty check passed (33 public tables and `auth.users`); streaming diagnostics worked.
Full per-step detail and the scope of what this does and does not prove: `docs/CUSTOMER_REFUNDS_STATUS.md`.

**Completed:** Phase 1 forward testing.
**Pending, not yet run:** rollback testing (draft plan with two open findings: `docs/CUSTOMER_REFUNDS_ROLLBACK_TEST_PLAN.md`); watchdog failure-path testing
(the watchdog is installed and bounded but has never fired, so only its quiet path is verified).
**Not started:** Phase 2 reporting and status (assertions pending in `tests/sql/customer_refunds_phase2_reporting.sql`, NOT RUN by design); Phase 3 screens.
**Never done:** anything against production.

The local database is currently left in the migrated state after this run (Phase 1 applied, tables empty).


## 2026-12-11: F1 and F2 revisions (written, not run)
The migration now tolerates the history table, append-only trigger/function and `valid_from` retained by a rollback (verified against a scratch copy of the expected definition, history digest checked before and after). The rollback keeps the trigger and function. New helpers in `lib/verify.mjs` (exact-difference and identical-fingerprint comparisons, data digests) and a rewritten `--stage rollback` using new fixtures `rollback_fixture_seeded.sql`, `rollback_void_fixture_refund.sql` and the suite `rollback_history_protection.sql`. None of this has been executed. The rollback stage must start from a reset database and ends with Phase 1 applied and empty.

## 2026-12-11 (later): TRUNCATE protection and refusal tests (written, not run)
The history table now has a statement-level TRUNCATE guard trigger and function, and TRUNCATE/REFERENCES/TRIGGER are revoked from `service_role` as well as `anon`/`authenticated`; the retained-object list moved to `tools/local-db/lib/retained.mjs` and includes the new trigger, function, and function privileges. `rollback_history_protection.sql` now also refuses owner and service_role TRUNCATE (plain, restart identity, cascade, and service_role with the privilege temporarily granted inside the forced rollback). New stage `--stage refusals` (`7-Run-Refusal-Tests.bat`): 20 transactional refusal cases, a positive control and cleanup. Order: reset, `5-Apply-Phase1-And-Test.bat` (fresh forward run), reset, `6-Run-Rollback-Test.bat`, reset, `7-Run-Refusal-Tests.bat`.

## 2026-12-23: revised Phase 1 forward run
First attempt (`20261223-184223-phase1`) failed at step 04 on a static reference to `payment_application_history` in the migration pre-flight (planned before the table exists on a fresh install); corrected with dynamic SQL, and the baseline was reconfirmed intact. Second attempt (`20261223-184621-phase1`): 32 PASS, 0 FAIL, 1 NOT RUN, accepted (details in `docs/CUSTOMER_REFUNDS_STATUS.md`). The database is in the migrated, empty state; the rollback and refusal stages each require a reset first.

## 2026-12-23: rollback attempt 1 failed, correction written
Run `20261223-185125-rollback` failed at D1 (account guard refused deleting the unused sales_refunds system account). Rollback script now uses a transaction-scoped, verified-and-restored exception to `accounts_guard()` (rollback plan, section 11). New: `sql/rollback_account_guard.sql`, `baseline-suites/ledger_posting.original.sql` (git blob fc64b7de, commit b1d1012), runner steps C3, E5, E6, F6, H3, J5, J6 and the I2 swap. Nothing executed since; the local database is still in the state left by the failed attempt (Phase 1 applied, committed test users f2 and f3 with history), so `3-Reset-Database.bat` is required before the next run.

## 2026-12-23: rollback retry passed
Run `20261223-190852-rollback`: 68 PASS, 0 FAIL, 1 expected NOT RUN (details in `docs/CUSTOMER_REFUNDS_STATUS.md` and rollback plan section 12). The local database now holds Phase 1 applied and empty. The refusal stage needs a reset first.

## 2026-12-23: rollback concurrency hardening (written, not run)
Rollback script: lock timeout, table locks, final quiet check. New stage `rollback-concurrency` and `8-Run-Rollback-Concurrency-Test.bat`. Requirements for running: a reset database, and NO other program (pgAdmin, psql) connected to `bcb_local_test`, because the rollback's quiet check refuses while any other client session is busy or invisible to the owner role. The existing rollback and refusal stages are affected the same way. Order when approved: reset, `6-Run-Rollback-Test.bat` (re-confirm the 68 checks with the hardened script), reset, `8-Run-Rollback-Concurrency-Test.bat`, then the refusal stage.

## 2026-12-23: hardened rollback re-run passed
Run `20261223-192026-rollback`: 68 PASS, 0 FAIL, 1 NOT RUN, identical to the previous passing run apart from timings. The database is in the migrated, empty state. The concurrency stage needs a reset and no other connections to `bcb_local_test`.

## 2026-12-23: rollback-concurrency harness fix (written, not run)
First run `20261223-192400-rollback-concurrency` crashed in the harness cleanup (unhandled 57P01 on idle sessions). New `lib/sessions.mjs`, a connection error hook in `lib/common.mjs`, stage changes in `run-tests.mjs`, and `9-Run-Harness-Self-Check.bat` (two deliberate-failure child runs; their FAIL summaries are expected). The local database still holds the state left by that run (Phase 1 applied, seeded users f2 and f3); the concurrency stage needs a reset first.

## 2026-12-23: self-check run 1 failed; corrections written (not run)
Result folders are now reserved atomically and never shared: `<timestamp>-<stage>` as before, with `-2`, `-3`, ... added after the stage name only if that folder already exists. See the rollback plan, section 17.

## 2026-12-23: harness self-check passed
Run `20261223-194420-rollback-concurrency-selfcheck` passed (6/6). The self-check needs no reset and does not need repeating. The acceptance stage (`8-Run-Rollback-Concurrency-Test.bat`) requires a fresh `3-Reset-Database.bat` first.

## 2026-12-23: rollback-concurrency run 1 failed; test corrected (not run)
The acceptance stage now has steps 3b, B2 and B3 in addition to the original scenarios, and failed scenarios run their comparison after cleanup. See the rollback plan, section 19. It still needs a fresh `3-Reset-Database.bat` before `8-Run-Rollback-Concurrency-Test.bat`.

## 2026-12-23: rollback-concurrency run 2 stopped at E4
The database currently holds the rolled-back state with all synthetic users. Run `3-Reset-Database.bat` before the next `8-Run-Rollback-Concurrency-Test.bat`. See the rollback plan, section 20.

## 2026-12-23: rollback-concurrency stage accepted
Run `20261223-201013-rollback-concurrency` passed (26 PASS, 0 FAIL, 1 expected NOT RUN). The database was left empty with Phase 1 applied. The refusal stage (`7-Run-Refusal-Tests.bat`) needs a fresh `3-Reset-Database.bat` first and separate approval. See the rollback plan, section 21.

## 2026-12-23: refusal stage accepted
Run `20261223-201324-refusals` passed (42 PASS, 0 FAIL, 1 expected NOT RUN). The database is left with Phase 1 applied and every table empty. All six stages are accepted; see `docs/CUSTOMER_REFUNDS_PHASE1_CLOSEOUT.md`. Any new test stage starts with `3-Reset-Database.bat`.
