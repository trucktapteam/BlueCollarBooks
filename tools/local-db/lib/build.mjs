// Builds the local test database from nothing: roles, database, shim, reconstructed baseline. Local PostgreSQL only.
import path from 'node:path';
import { connect, assertLocalServer, readSql, TOOLS_DIR, BASELINE_DIR, DB, OWNER } from './common.mjs';

const BASELINE_FILES = ['010_tables.sql', '020_constraints.sql', '030_indexes.sql', '040_functions.sql', '050_triggers.sql', '060_views.sql', '070_rls_policies.sql', '080_grants.sql'];

// sup: a connected superuser client (database "postgres"). ownerPassword: the throwaway password of bcb_test_owner.
// setOwnerPassword: true on first setup (sets it), false on reset (the role already has it).
export async function buildDatabase({ sup, ownerPassword, setOwnerPassword, log = console.log }) {
  await assertLocalServer(sup);

  const ext = (await sup.query(`select name from pg_available_extensions where name in ('pgcrypto', 'uuid-ossp')`)).rows.map((r) => r.name);
  if (ext.length < 2) throw new Error('This PostgreSQL install is missing the "contrib" extensions pgcrypto / uuid-ossp. Re-run the PostgreSQL installer and keep the default components.');

  log('  creating roles (anon, authenticated, service_role, bcb_test_owner) ...');
  await sup.query(readSql(path.join(TOOLS_DIR, 'sql', '00_cluster_roles.sql')));
  if (setOwnerPassword) await sup.query(`alter role ${OWNER} password ${sup.escapeLiteral(ownerPassword)}`);

  log('  creating database ' + DB + ' ...');
  let collation = 'ICU en-US (matches production)';
  try {
    await sup.query(`create database ${DB} owner ${OWNER} template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US' lc_collate 'C' lc_ctype 'C'`);
  } catch (e) {
    log('  WARNING: ICU collation unavailable (' + e.message + '). Falling back to the "C" collation; text sort order can differ from production.');
    collation = 'libc C (DIFFERS from production ICU en-US)';
    await sup.query(`create database ${DB} owner ${OWNER} template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'`);
  }

  const s2 = await connect({ user: 'postgres', password: sup.connectionParameters.password, database: DB });
  try {
    log('  installing extensions, shim schemas and the environment marker ...');
    await s2.query(readSql(path.join(TOOLS_DIR, 'sql', '01_database_objects_pre.sql')));
    await s2.query(`insert into bcb_local.marker values ('collation', $1)`, [collation]);
  } finally { await s2.end(); }

  const o = await connect({ user: OWNER, password: ownerPassword, database: DB });
  try {
    log('  loading the auth shim ...');
    await o.query(readSql(path.join(TOOLS_DIR, 'sql', '02_auth_shim_generated.sql')));
    for (const f of BASELINE_FILES) {
      log('  loading baseline ' + f + ' ...');
      try { await o.query(readSql(path.join(BASELINE_DIR, f))); }
      catch (e) { throw new Error(`Loading ${f} failed: ${e.message}${e.position ? ' (position ' + e.position + ')' : ''}${e.where ? '\n' + e.where : ''}`); }
    }
    await o.query(readSql(path.join(TOOLS_DIR, 'sql', '03_default_privileges.sql')));
  } finally { await o.end(); }
  return { collation };
}
