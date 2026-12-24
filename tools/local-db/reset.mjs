// Destroys and rebuilds the local TEST database only. Run through 3-Reset-Database.bat.
// Refuses unless: the server is this computer and PostgreSQL 17, the database is named bcb_local_test, and it carries the
// BCB environment marker. Anything else is left alone.
import { askHidden, askLine, connect, assertLocalServer, assertTestDatabase, DB, OWNER } from './lib/common.mjs';
import { buildDatabase } from './lib/build.mjs';
import { runAcceptanceChecks } from './lib/acceptance.mjs';

console.log(`\nBCB local test database - RESET\n-------------------------------\nThis DELETES the database "${DB}" on this computer and rebuilds it from the reconstructed baseline.\nNo other database is touched.\n`);
const supPw = await askHidden('PostgreSQL superuser ("postgres") password: ');
let sup;
try { sup = await connect({ user: 'postgres', password: supPw, database: 'postgres' }); }
catch (e) { console.error('\nCould not connect to PostgreSQL on this computer: ' + e.message); process.exit(1); }

try {
  await assertLocalServer(sup);
  const exists = (await sup.query('select 1 from pg_database where datname = $1', [DB])).rowCount > 0;
  if (exists) {
    const chk = await connect({ user: 'postgres', password: supPw, database: DB });
    try { await assertTestDatabase(chk); } finally { await chk.end(); }
    console.log(`Verified: local server, database "${DB}", environment marker present.`);
    const answer = await askLine('Type RESET (capital letters) and press Enter to delete and rebuild it: ');
    if (answer !== 'RESET') { console.log('Cancelled. Nothing was changed.'); process.exit(0); }
    await sup.query(`drop database ${DB} with (force)`);
    console.log('  old test database dropped.');
  } else {
    console.log(`The database "${DB}" does not exist yet; building it fresh.`);
  }
  const roleExists = (await sup.query('select 1 from pg_roles where rolname = $1', [OWNER])).rowCount > 0;
  let ownerPw, set = false;
  if (!roleExists) {
    console.log('\nThe test login does not exist; choose a THROWAWAY password for it (never reuse a real one).');
    const a = await askHidden('Throwaway test password (at least 8 characters): '), b = await askHidden('Type it again: ');
    if (a !== b || a.length < 8 || a === supPw) { console.error('Passwords did not match / too short / same as superuser. Nothing was changed.'); process.exit(1); }
    ownerPw = a; set = true;
  } else ownerPw = await askHidden('Throwaway test password for "' + OWNER + '" (the one you chose in setup): ');
  console.log('\nBuilding ...');
  const { collation } = await buildDatabase({ sup, ownerPassword: ownerPw, setOwnerPassword: set });
  console.log('  collation: ' + collation + '\n\nChecking the result ...');
  const ok = await runAcceptanceChecks(ownerPw);
  console.log(ok ? '\nRESET COMPLETE.' : '\nRESET FINISHED WITH PROBLEMS - see above.');
  process.exit(ok ? 0 : 1);
} catch (e) { console.error('\nRESET REFUSED OR FAILED: ' + e.message); process.exit(1); }
finally { await sup.end().catch(() => {}); }
