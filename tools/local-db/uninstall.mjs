// Removes everything this toolkit created in PostgreSQL: the test database and the test roles. Run through 4-Remove-Test-Environment.bat.
// Same safety checks as reset. Does not uninstall PostgreSQL itself.
import { askHidden, askLine, connect, assertLocalServer, assertTestDatabase, DB, OWNER } from './lib/common.mjs';

console.log(`\nBCB local test environment - REMOVE\n-----------------------------------\nDeletes database "${DB}" and the roles ${OWNER}, anon, authenticated, service_role from THIS computer's PostgreSQL.\n`);
const supPw = await askHidden('PostgreSQL superuser ("postgres") password: ');
let sup;
try { sup = await connect({ user: 'postgres', password: supPw, database: 'postgres' }); }
catch (e) { console.error('Could not connect: ' + e.message); process.exit(1); }
try {
  await assertLocalServer(sup);
  if ((await sup.query('select 1 from pg_database where datname = $1', [DB])).rowCount) {
    const chk = await connect({ user: 'postgres', password: supPw, database: DB });
    try { await assertTestDatabase(chk); } finally { await chk.end(); }
    if ((await askLine('Type REMOVE (capital letters) and press Enter: ')) !== 'REMOVE') { console.log('Cancelled.'); process.exit(0); }
    await sup.query(`drop database ${DB} with (force)`); console.log('  database dropped.');
  } else console.log('  database not present.');
  for (const stmt of [`revoke set on parameter session_replication_role from ${OWNER}`, `drop role if exists ${OWNER}`, 'drop role if exists service_role', 'drop role if exists authenticated', 'drop role if exists anon']) {
    try { await sup.query(stmt); console.log('  ok: ' + stmt); } catch (e) { console.log('  skipped: ' + stmt + ' (' + e.message + ')'); }
  }
  console.log('\nDone.');
} catch (e) { console.error('REFUSED OR FAILED: ' + e.message); process.exit(1); }
finally { await sup.end().catch(() => {}); }
