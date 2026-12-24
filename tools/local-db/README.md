# BCB local test database (free, on your computer only)

A throwaway PostgreSQL 17 database named `bcb_local_test` on **your computer**, rebuilt from a schema-only copy of the
production definitions. It holds **synthetic test data only**. It never connects to Supabase, Plaid, Stripe, the internet,
TruckTap or the real LFR company, and none of these tools needs any production credential.

## One-time setup (about 5 minutes)

You already installed PostgreSQL 17. Keep its "postgres" superuser password to yourself.

1. Open the BlueCollarBooks folder, then `tools` then `local-db`.
2. Double-click **`1-Setup.bat`**. A black window opens.
   - First time only, it downloads one small helper package (`pg`). Wait for it.
   - It asks for the PostgreSQL **postgres password** (the one you chose at install). Type it and press Enter. **Nothing appears while you type. That is normal.**
   - It asks you to invent a **throwaway password** for the test login (8+ characters, not your real password, not the postgres one). Type it twice.
   - It builds the database and runs its own checks. At the end it says **SETUP COMPLETE** (or says what is wrong).
3. Double-click **`2-Run-Baseline-Tests.bat`**. Type the **throwaway password** when asked.
   - This runs every existing SQL test suite against the database **before** the refund migration, using the original privileges suite.
   - When it finishes, a summary shows `PASS`, `FAIL` and `NOT RUN` for every step. The same text is saved at `local-test-results\LATEST-SUMMARY.txt` in the BlueCollarBooks folder.
4. Tell Claude "baseline done". Claude reads the results and reviews them with you.

**Do not run `5-Apply-Phase1-And-Test.bat`, `6-Run-Rollback-Test.bat` or `7-Run-Refusal-Tests.bat` until Claude tells you to.** They are the only steps that apply the customer refund migration, and they also ask you to type a confirmation phrase.

If any step shows `FAIL`, the run stops there. Do not retry blindly: send Claude the summary.

## The files

| File | What it does |
| --- | --- |
| `1-Setup.bat` | Creates the roles and the `bcb_local_test` database, loads the schema, checks the result. Refuses if the database already exists. |
| `2-Run-Baseline-Tests.bat` | Safety checks, production-fingerprint comparison, auth-shim checks, the original privileges suite, all existing suites. Applies nothing. |
| `3-Reset-Database.bat` | Deletes and rebuilds `bcb_local_test` only. Refuses unless the server is this computer, the name is `bcb_local_test`, and the environment marker is present. You must type `RESET`. |
| `4-Remove-Test-Environment.bat` | Removes the test database and test roles. You must type `REMOVE`. Does not uninstall PostgreSQL. |
| `5-Apply-Phase1-And-Test.bat` | **Not yet.** Applies the Phase 1 migration to the local database, runs the Phase 1 suite, re-runs all suites, runs the two-session concurrency test. |
| `6-Run-Rollback-Test.bat` | **Not yet.** Tests the rollback script on a freshly reset database. |
| `9-Run-Harness-Self-Check.bat` | **Not yet.** Checks only that the test harness reports an unexpected connection termination and an uncaught error as failures (two child runs fail on purpose; the database is not changed). |
| `8-Run-Rollback-Concurrency-Test.bat` | **Not yet.** Runs the rollback against deliberately blocked and competing sessions (lock timeouts, provisioning in progress, a blocked call, a stale-function probe). Needs a reset first, and no other program connected to the test database. |
| `7-Run-Refusal-Tests.bat` | **Not yet.** Tests that the migration refuses incompatible or partial states (every odd state is created in a transaction that is rolled back). Needs a reset first. |

Test logs are plain text in `local-test-results\<date-time>-<stage>\` (one numbered file per step plus `SUMMARY.txt`). They are ignored by Git.

## How it is kept safe

- **This computer only.** The tools connect to `127.0.0.1` and nothing else; the address is fixed in the code. They refuse if the server reports another address, is not PostgreSQL 17, or has Supabase platform roles.
- **Positive identification before anything runs.** Every test and every destructive action first checks the database name (`bcb_local_test`) and a marker row (`bcb_local.marker`, value `bcb-local-test-v1`) that only setup creates.
- **No passwords on disk.** Passwords are typed at a hidden prompt, held in memory for that run, and passed to child processes through the process environment. They are never in scripts, repository files, command lines, logs or Git. (PostgreSQL itself stores a salted hash of the role password inside the database, as it always does.)
- **Restricted test login.** Tests run as `bcb_test_owner`: not a superuser, cannot create roles or databases, owns only `bcb_local_test`, limited to 60 connections. The superuser password is used only by setup, reset and remove.
- **No server-wide configuration changes.** No edit to `postgresql.conf` or `pg_hba.conf`. Cluster-wide it adds only four roles (`anon`, `authenticated`, `service_role`, `bcb_test_owner`) and one permission (`SET session_replication_role`) for the test login. `4-Remove-Test-Environment.bat` takes them back out.
- **Schema only.** The baseline files contain definitions and privileges, never rows. They were scanned for keys, tokens, JWTs, connection strings and URLs; none found.

## How the local database differs from real Supabase

These are the known differences, and what protects against each. The fingerprint check compares **765 production objects** (tables, columns, constraints, indexes, triggers, policies, views, all 149 functions, effective privileges of every table/view/function/sequence for `public`, `anon`, `authenticated` and `service_role`, schema privileges, the auth helper functions, `auth.users` columns and constraints, and the three application roles' attributes) and fails on any difference.

| Area | Real Supabase | Local test database | Effect on our tests |
| --- | --- | --- | --- |
| Sign-in service | GoTrue issues JWTs; PostgREST sets request claims | None. Tests set `request.jwt.claims` themselves, exactly as our suites already do | None. `auth.uid()`, `auth.role()`, `auth.email()`, `auth.jwt()` are the **same function text** as production (fingerprint-verified), and `shim_behaviour.sql` proves they read the claims |
| `auth` schema | Many tables (sessions, identities, ...) and triggers | Only `auth.users` (same columns, types, primary/unique/check constraints as production, no rows, no triggers; plain indexes that are not constraints are not copied) and the four helper functions | None: the BCB schema references only `auth.users(id)` (38 foreign keys) and `auth.uid()` |
| Owner role | `postgres`: not a superuser, bypasses RLS, can create roles/databases | `bcb_test_owner`: not a superuser, bypasses RLS, **cannot** create roles or databases, has `SET session_replication_role` | None for our suites. Fingerprint-compared attributes of anon/authenticated/service_role are identical, including `statement_timeout` (3s / 8s) |
| Platform roles | `supabase_admin`, `supabase_auth_admin`, `authenticator`, `dashboard_user`, ... | Not created. Grants to them are omitted | None: no BCB function, policy or suite uses them. A server that has them is refused by the safety check |
| Extensions | pgcrypto, uuid-ossp (schema `extensions`), pg_stat_statements, supabase_vault | pgcrypto and uuid-ossp in schema `extensions`; the other two are not installed | None: no BCB function or default uses them (scanned) |
| Other schemas | storage, realtime, vault, graphql, ... | Not present | None: BCB database objects do not use them |
| Collation | ICU `en_US` | ICU `en-US` (setup warns and records it if ICU is missing and "C" collation is used) | Text ordering could differ only in the fallback case |
| Settings and extras | `supautils`, pg_cron, network policies, connection pooler, WAL, backups | Stock PostgreSQL 17, direct connections | None for correctness. Concurrency tests use real simultaneous connections |
| Data | Real customer data | Synthetic only | Intended |
| Object ownership | `postgres` | `bcb_test_owner` | Security-definer functions run as an RLS-bypassing, non-superuser owner in both |

`tools/local-db/sql/shim_behaviour.sql` (run by setup and by the baseline stage) checks the behaviours our suites depend on:
claims reading, role switching, per-user row visibility, cross-user write refusal, no access for `anon`/`authenticated` to
`auth.users`, `service_role` bypassing RLS, foreign keys to `auth.users`, extensions and the restricted-owner properties.

## Troubleshooting

- *"Could not connect to PostgreSQL"*: check the superuser password and that the PostgreSQL service is running (Windows Start > Services > `postgresql-x64-17`). If you installed it on a different port, set the environment variable `BCB_LOCAL_PG_PORT` before running.
- *"missing the contrib extensions"*: re-run the PostgreSQL installer and keep the default components.
- *Windows Defender / firewall prompt for node.exe*: it only talks to your own computer; allow on private networks or cancel, either works.
- *Forgot the throwaway password*: run `4-Remove-Test-Environment.bat` (it needs only the postgres password), then `1-Setup.bat` and choose a new one. Everything in it is synthetic, so nothing is lost.
- *A step says FAIL*: the run stops there. Send Claude `local-test-results\LATEST-SUMMARY.txt`.

## Maintenance

- `generate_baseline.py` regenerates the baseline SQL from a fresh read-only catalog snapshot; see `db/baseline/reconstructed_2026-12-13/README.md`.
- `sql/fingerprint.sql` is a read-only query that can be run on any database to compare it with `PROD_FINGERPRINT.tsv`.
