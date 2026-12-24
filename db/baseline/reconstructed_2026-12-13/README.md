# Reconstructed baseline schema (2026-12-13)

**What this is.** A schema-only reconstruction of the production database `omkwzccridjngrdrmlqm` (Supabase, PostgreSQL 17.6)
as it stood on 2026-12-13, **before** the customer refund Phase 1 migration. It exists because the repository does not contain
the original migration history (see `docs/MAINTENANCE_ISSUES.md`, issue M1). It is preserved here for local development,
testing and recovery of the *structure* of the database.

**What this is not.** It is not a backup. It contains no rows. Restoring production data needs Supabase's own backups.

## Contents

| File | Content |
| --- | --- |
| `010_tables.sql` | 31 tables (columns, types, defaults, identity) |
| `020_constraints.sql` | primary keys, unique, check constraints, then foreign keys (185) |
| `030_indexes.sql` | 41 indexes that are not constraints (96 including constraint indexes, per the fingerprint) |
| `040_functions.sql` | all 149 public functions exactly as `pg_get_functiondef` reports them, plus their EXECUTE grants |
| `050_triggers.sql` | 57 triggers (including deferred constraint triggers) |
| `060_views.sql` | 11 views in dependency order, all `security_invoker = true` |
| `070_rls_policies.sql` | row level security on all 31 tables and 28 policies |
| `080_grants.sql` | table, view and sequence privileges for `anon`, `authenticated`, `service_role` |
| `PROD_FINGERPRINT.tsv` | 765 hashes / effective-privilege strings from production, used by the local verification |

The `auth` shim generated alongside it is `tools/local-db/sql/02_auth_shim_generated.sql`.

## How it was produced

1. Read-only catalog queries against production (`pg_catalog` functions such as `pg_get_functiondef`, `pg_get_viewdef`,
   `pg_get_constraintdef`, `pg_get_indexdef`, `pg_get_triggerdef`, `pg_policies`, `aclexplode`). **No table was read.**
   Only the blue-collar-books project was queried for this; no other project.
2. `tools/local-db/generate_baseline.py` turned the snapshot into the SQL files above. The snapshot itself is not kept.
3. `tools/local-db/sql/fingerprint.sql` (same query run on production and locally) is the proof of equivalence: setup and the
   baseline test stage fail if the local database differs from `PROD_FINGERPRINT.tsv` in any object or effective privilege.

## Secret and data scan

The snapshot was scanned for JWT-shaped strings, `sk_live_`/`sk_test_` keys, PEM blocks, 40+ character hex strings,
`password =` assignments, `postgres://` URLs and any `http(s)://` URL: **zero matches**. The files contain only definitions
and privileges. Table and column names such as `plaid_items.access_token` appear as names only. (No row data was ever queried.)

## Known limits

- Objects owned by Supabase's platform (schemas `auth` beyond `auth.users` and the four helper functions, `storage`,
  `realtime`, `vault`, `graphql`), the extensions `pg_stat_statements` and `supabase_vault`, and grants to platform roles are not
  reconstructed. No BCB object depends on them (scanned).
- Ownership is the local test owner role, standing in for `postgres`.
- Only indexes that are not constraints are in `030_indexes.sql`; constraint indexes come from `020_constraints.sql`.
- Production configuration (connection pooling, backups, network restrictions) is out of scope.
- If production changes, regenerate: run the read-only catalog queries again, rerun the generator and the fingerprint query,
  and replace `PROD_FINGERPRINT.tsv`. Until then the local environment reflects 2026-12-13.
