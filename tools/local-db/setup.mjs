// First-time setup of the local test database. Run through 1-Setup.bat. Local PostgreSQL only; synthetic data only.
import { askHidden, connect, assertLocalServer, DB, OWNER, HOST, PORT } from './lib/common.mjs';
import { buildDatabase } from './lib/build.mjs';
import { runAcceptanceChecks } from './lib/acceptance.mjs';

console.log(`
BCB local test database - first-time setup
------------------------------------------
This creates a database named "${DB}" on THIS computer (${HOST}:${PORT}) and a restricted
test login named "${OWNER}". It contains the production table/function/security definitions
but NO data. Nothing here ever connects to the internet, Supabase, Plaid or Stripe.
`);

const supPw = await askHidden('PostgreSQL superuser ("postgres") password - the one you chose when you installed PostgreSQL: ');
let sup;
try { sup = await connect({ user: 'postgres', password: supPw, database: 'postgres' }); }
catch (e) { console.error('\nCould not connect to PostgreSQL on this computer: ' + e.message + '\nCheck that PostgreSQL is running and that the password is right.'); process.exit(1); }

try {
  await assertLocalServer(sup);
  if ((await sup.query('select 1 from pg_database where datname = $1', [DB])).rowCount) {
    console.error(`\nThe database "${DB}" already exists. To rebuild it from scratch, run 3-Reset-Database.bat instead.`);
    process.exit(1);
  }
  console.log('\nChoose a THROWAWAY password for the test login "' + OWNER + '". It only protects this local test database.');
  console.log('Do not reuse any real password. You will type it each time you run the tests. It is never saved anywhere.');
  const p1 = await askHidden('Throwaway test password (at least 8 characters): ');
  const p2 = await askHidden('Type it again: ');
  if (p1 !== p2 || p1.length < 8) { console.error('\nThe two entries did not match, or were shorter than 8 characters. Nothing was changed.'); process.exit(1); }
  if (p1 === supPw) { console.error('\nUse a DIFFERENT password from the PostgreSQL superuser password. Nothing was changed.'); process.exit(1); }

  console.log('\nBuilding ...');
  const { collation } = await buildDatabase({ sup, ownerPassword: p1, setOwnerPassword: true });
  console.log('  collation: ' + collation);
  console.log('\nChecking the result against the production fingerprint and the auth shim ...');
  const ok = await runAcceptanceChecks(p1);
  console.log(ok ? '\nSETUP COMPLETE. Next: double-click 2-Run-Baseline-Tests.bat' : '\nSETUP FINISHED WITH PROBLEMS - see above and local-test-results\\LATEST-SUMMARY.txt. Do not continue until this is resolved.');
  process.exit(ok ? 0 : 1);
} catch (e) {
  console.error('\nSETUP FAILED: ' + e.message + '\nThe test database may be partly built. Run 3-Reset-Database.bat to start clean.');
  process.exit(1);
} finally { await sup.end().catch(() => {}); }
