// Test runner for the local test database. Usage (through the .bat files):  node run-tests.mjs --stage baseline|phase1|rollback
//   baseline : verify environment, then the ORIGINAL privileges suite + every existing SQL suite, BEFORE the refund migration.
//   phase1   : apply the customer refund Phase 1 migration, run its suite, re-run all existing suites, run the concurrency test.
//   rollback : on a freshly reset database, prove the rollback script restores the baseline and refuses once a refund exists.
// Results: PASS / FAIL / NOT RUN, one readable log per step in local-test-results\<timestamp>-<stage>\ and SUMMARY.txt.
// The first FAIL stops the run; the remaining steps are reported as NOT RUN. Passwords are typed hidden and never saved.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { askHidden, askLine, connect, assertTestDatabase, runSuite, runScript, readSql, Report, ROOT, TOOLS_DIR, RESULTS_DIR, HOST, PORT, DB, OWNER } from './lib/common.mjs';
import { RETAINED } from './lib/retained.mjs';
import { createSessionKit, makeScenario, installEmergency, writeInProgress } from './lib/sessions.mjs';
import { compareFingerprint, fingerprintMap, checkExactDifferences, checkSameFingerprint, dataDigest, checkSameDigest } from './lib/verify.mjs';

const stage = (process.argv.find((a) => a.startsWith('--stage=')) || process.argv[process.argv.indexOf('--stage') + 1] || '').replace('--stage=', '');
if (!['baseline', 'phase1', 'rollback', 'refusals', 'rollback-concurrency', 'rollback-concurrency-selfcheck', 'rollback-concurrency-selfcheck-child'].includes(stage)) { console.error('Usage: node run-tests.mjs --stage baseline|phase1|rollback|refusals|rollback-concurrency|rollback-concurrency-selfcheck'); process.exit(2); }

const SQL_DIR = path.join(ROOT, 'tests', 'sql');
const MIGRATION = path.join(ROOT, 'db', 'migrations', '2026-12-13_customer_refunds_phase1.sql');
const ROLLBACK = path.join(ROOT, 'db', 'rollback', '2026-12-13_customer_refunds_phase1_rollback.sql');
const existingSuites = () => fs.readdirSync(SQL_DIR).filter((f) => f.endsWith('.sql') && !f.startsWith('customer_refunds_') && f !== 'security_privileges.sql').sort();

console.log(`\nBCB local tests - stage: ${stage}\n(host ${HOST}:${PORT}, database ${DB}; nothing else is touched)\n`);
const pw = stage === 'rollback-concurrency-selfcheck-child' && process.env.BCB_SELFCHECK_CHILD === '1' ? process.env.PGPASSWORD : await askHidden(`Throwaway test password for "${OWNER}": `);

if (stage === 'phase1' && (await askLine('This APPLIES the customer refund Phase 1 migration to the LOCAL test database.\nType APPLY PHASE 1 and press Enter to continue: ')) !== 'APPLY PHASE 1') { console.log('Cancelled. Nothing was changed.'); process.exit(0); }
if (stage === 'rollback' && (await askLine('This is the full rollback test. It applies Phase 1 several times, rolls it back twice, commits synthetic users and refunds, and removes them again.\nIt must START from a freshly reset database and it ENDS with Phase 1 applied and the database empty (the state 5-Apply-Phase1-And-Test.bat leaves).\nType RUN ROLLBACK TEST and press Enter to continue: ')) !== 'RUN ROLLBACK TEST') { console.log('Cancelled. Nothing was changed.'); process.exit(0); }

if (stage === 'refusals' && (await askLine('This tests that the Phase 1 migration REFUSES incompatible or partial states. Each odd state is created inside a transaction that is always rolled back.\nIt also applies Phase 1, commits synthetic users, rolls Phase 1 back and re-applies it. It must START from a freshly reset database and it ENDS with Phase 1 applied and the database empty.\nType RUN REFUSAL TESTS and press Enter to continue: ')) !== 'RUN REFUSAL TESTS') { console.log('Cancelled. Nothing was changed.'); process.exit(0); }

if (stage === 'rollback-concurrency' && (await askLine('This runs the rollback script against deliberately blocked and competing local sessions (lock timeouts, a provisioning call already running, a blocked call, and a stale-function probe).\nIt must START from a freshly reset database; it applies Phase 1, commits synthetic users, rolls Phase 1 back once and re-applies it, and ENDS with Phase 1 applied and the database empty.\nType RUN ROLLBACK CONCURRENCY and press Enter to continue: ')) !== 'RUN ROLLBACK CONCURRENCY') { console.log('Cancelled. Nothing was changed.'); process.exit(0); }

if (stage === 'rollback-concurrency-selfcheck' && (await askLine('This checks the TEST HARNESS ONLY (it changes nothing in the database): it deliberately makes two child runs fail and verifies that each one is reported as a failure with a non-zero exit status.\nThe two child runs will show FAIL on purpose; that is what is being checked.\nType RUN HARNESS SELFCHECK and press Enter to continue: ')) !== 'RUN HARNESS SELFCHECK') { console.log('Cancelled. Nothing was changed.'); process.exit(0); }

const rep = new Report(stage);
const TEST_APP = 'bcb-rollback-test', OBS_APP = 'bcb-rollback-observer';
const GUARDED = ['rollback-concurrency', 'rollback-concurrency-selfcheck', 'rollback-concurrency-selfcheck-child'];
let kit = null;
if (GUARDED.includes(stage)) {
  kit = createSessionKit({ password: pw });                                           // installs the connection error listener for every connection from here on
  installEmergency({ rep, kit, apps: [TEST_APP, OBS_APP] });                          // any uncaught error becomes a recorded FAIL, a bounded cleanup and a non-zero exit
  writeInProgress(rep, stage);                                                        // LATEST-SUMMARY.txt now says INCOMPLETE, so an older success cannot pass for this run
}
// Final verification for the guarded stages. Uses rep.add directly, so it runs even after an earlier failure. Awards no PASS unless every test session is gone.
const finalCheck = async (observer) => {
  if (observer) await kit.closeSession(observer).catch(() => {});
  const fin = await kit.cleanup({ final: true, apps: [TEST_APP, OBS_APP] });
  const unex = kit.drainUnexpected();
  const problems = [...(fin.ok ? [] : fin.problems), ...unex.map((x) => `unexpected connection error: ${x.label} pid ${x.pid} ${x.code} ${x.message}`)];
  rep.add('Z Final verification: every test session ended, none remains, no unexpected connection error occurred', problems.length ? 'FAIL' : 'PASS', problems.length ? problems.join('\n') : `${fin.ended} session(s) ended, ${fin.terminated} terminated; none remain`);
};
const step = async (name, fn) => {
  if (rep.stopped) return rep.notRun(name, 'stopped after an earlier failure');
  try { const r = await fn(); rep.add(name, r.status, r.detail || '', { ms: r.ms }); }
  catch (e) { rep.add(name, 'FAIL', String(e.message || e)); }
};
const suite = (label, file) => step(label, () => runSuite(pw, file));

async function withDb(fn) {
  const c = await connect({ user: OWNER, password: pw, database: DB });
  try { await assertTestDatabase(c); return await fn(c); } finally { await c.end().catch(() => {}); }
}
const phase1Present = (c) => c.query(`select to_regclass('public.customer_refunds') is not null as p`).then((r) => r.rows[0].p);

async function preflight(requirePristine) {
  return withDb(async (c) => {
    if (requirePristine && await phase1Present(c)) return { status: 'FAIL', detail: 'Phase 1 objects already exist in this database. Run 3-Reset-Database.bat first.' };
    return { status: 'PASS', detail: 'host is this computer, database name and environment marker verified' + (requirePristine ? '; Phase 1 not yet applied' : '') };
  });
}
async function fingerprint(allowed) {
  return withDb(async (c) => { const f = await compareFingerprint(c, { allowed }); return { status: f.ok ? 'PASS' : 'FAIL', detail: f.detail }; });
}
// ---- concurrency step: streamed log, live progress, and a no-progress watchdog -----------------------------------------------------------------
const CONC_NAME = 'Concurrent two-session tests (customer_refunds_concurrency.mjs)';
const CONC_APP = 'bcb-concurrency-test';                       // the script's sessions identify themselves with this (PGAPPNAME), so only they can be cancelled
const WATCHDOG_MS = 60_000;                                     // no output at all from the script for this long = the step FAILS (never a pass)
const CANCEL_GRACE_MS = 30_000, TERMINATE_GRACE_MS = 10_000, KILL_GRACE_MS = 5_000, DIAG_TIMEOUT_MS = 15_000;
const SYNTHETIC_USERS = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2'];   // the only users the concurrency script creates
const sleepMs = (ms) => new Promise((res) => setTimeout(res, ms));
const bounded = (promise, ms, what) => { let t; return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} did not finish within ${ms / 1000}s`)), ms); })]).finally(() => clearTimeout(t)); };
const fmtRows = (rows) => (rows.length ? rows.map((x) => '  ' + JSON.stringify(x)).join('\n') : '  (none)');

// Every diagnostic connection re-verifies host, database name and environment marker first; sessions are filtered to this database, this role
// and the script's application name. Nothing here prints a password or connection string.
async function diagConnection() {
  const c = await connect({ user: OWNER, password: pw, database: DB });
  await assertTestDatabase(c);
  await c.query(`set statement_timeout = '5s'`);
  return c;
}
async function lockSnapshot(c) {
  const sessions = (await c.query(`select pid, usename, application_name, state, wait_event_type, wait_event, to_char(now() - xact_start, 'HH24:MI:SS') as txn_age,
      to_char(now() - state_change, 'HH24:MI:SS') as since_change, left(query, 100) as last_query from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid() order by xact_start nulls last`)).rows;
  const blocking = (await c.query(`select pid as waiting_pid, pg_blocking_pids(pid) as blocked_by, wait_event_type, wait_event, left(query, 100) as waiting_query from pg_stat_activity
    where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`)).rows;
  const locks = (await c.query(`select pid, granted, mode from pg_locks where locktype = 'advisory' order by granted desc, pid`)).rows;
  return `sessions on ${DB}:\n${fmtRows(sessions)}\nblocking relationships:\n${fmtRows(blocking)}\nadvisory locks:\n${fmtRows(locks)}`;
}
async function remainingSyntheticRecords() {
  const c = await diagConnection();
  try {
    const v = (await c.query(`select (select count(*)::int from auth.users where id = any($1::uuid[])) users, (select count(*)::int from customers where user_id = any($1::uuid[])) customers,
      (select count(*)::int from invoices where user_id = any($1::uuid[])) invoices, (select count(*)::int from payments where user_id = any($1::uuid[])) payments,
      (select count(*)::int from customer_refunds where user_id = any($1::uuid[])) customer_refunds, (select count(*)::int from payment_application_history where user_id = any($1::uuid[])) history,
      (select count(*)::int from journal_entries where user_id = any($1::uuid[])) journal_entries, (select count(*)::int from journal_lines where user_id = any($1::uuid[])) journal_lines,
      (select count(*)::int from accounts where user_id = any($1::uuid[])) accounts, (select count(*)::int from bank_accounts where user_id = any($1::uuid[])) bank_accounts,
      (select count(*)::int from plaid_items where user_id = any($1::uuid[])) plaid_items`, [SYNTHETIC_USERS])).rows[0];
    const left = Object.entries(v).filter(([, n]) => n > 0);
    return left.length ? 'REMAINING synthetic records for the two concurrency test users: ' + left.map(([k, n]) => `${k}=${n}`).join(', ') + ' (a database reset is needed)' : 'no synthetic records remain for the two concurrency test users';
  } finally { await c.end().catch(() => {}); }
}
// kind 'cancel' = cancel the running statement of test sessions that are active; kind 'terminate' = end every remaining test session (their open transactions roll back).
async function stopTestSessions(c, kind) {
  const fn = kind === 'cancel' ? 'pg_cancel_backend' : 'pg_terminate_backend';
  const rows = (await c.query(`select pid, state, ${fn}(pid) as done from pg_stat_activity where datname = current_database() and usename = $1 and application_name = $2 and pid <> pg_backend_pid()
    ${kind === 'cancel' ? `and state = 'active'` : ''}`, [OWNER, CONC_APP])).rows;
  return rows;
}

function concurrency() {
  return new Promise((resolve) => {
    const script = path.join(ROOT, 'tests', 'concurrency', 'customer_refunds_concurrency.mjs');
    const pgEntry = path.join(TOOLS_DIR, 'node_modules', 'pg', 'lib', 'index.js');
    const env = { ...process.env, PGHOST: HOST, PGPORT: String(PORT), PGUSER: OWNER, PGPASSWORD: pw, PGDATABASE: DB, PGAPPNAME: CONC_APP, BCB_LOCAL_TEST_CONFIRMED: '1', PG_MODULE: pathToFileURL(pgEntry).href };
    const t0 = Date.now(); const log = rep.streamStart(CONC_NAME);
    let out = ''; let lastOutput = Date.now(); let lastScenario = '(none yet)'; let carry = ''; let exited = false; let watchdogFired = false; let watchdogDone = Promise.resolve(); let settled = false;
    const finish = (status, extra = {}) => { if (settled) return; settled = true; clearInterval(timer); resolve({ status, detail: out || '(no output)', ms: Date.now() - t0, ...extra }); };
    const p = spawn(process.execPath, [script], { env, cwd: ROOT });
    // every chunk goes to the numbered log immediately; scenario starts, check results and the final lines are echoed to the console as they arrive
    const SHOW = /^(SCENARIO|PASS|FAIL|INFO|SUMMARY|INTERRUPTED|CLEANUP|cleanup|WATCHDOG|ALL PASS|RESULT)/;
    const onData = (d) => {
      const t = String(d); out += t; log.write(t); lastOutput = Date.now();
      const lines = (carry + t).split('\n'); carry = lines.pop();
      for (const l of lines) { const m = /^SCENARIO START: (.*)/.exec(l); if (m) lastScenario = m[1]; if (SHOW.test(l)) console.log('      | ' + l.slice(0, 200)); }
    };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    const wlog = (line) => { const t = line + '\n'; out += t; log.write(t); console.log('      | ' + line.split('\n')[0].slice(0, 200)); };
    const waitExit = async (ms) => { const end = Date.now() + ms; while (!exited && Date.now() < end) await sleepMs(250); return exited; };

    const watchdog = async () => {
      wlog(`WATCHDOG: the concurrency script produced no output for ${WATCHDOG_MS / 1000}s. Last scenario reached: ${lastScenario}. This step will be reported as FAILED.`);
      let c = null;
      try {
        c = await bounded(diagConnection(), DIAG_TIMEOUT_MS, 'diagnostic connection');
        wlog('WATCHDOG: evidence captured BEFORE any cancellation (local test database only):\n' + await bounded(lockSnapshot(c), DIAG_TIMEOUT_MS, 'lock snapshot'));
        const cancelled = await bounded(stopTestSessions(c, 'cancel'), DIAG_TIMEOUT_MS, 'cancelling blocked statements');
        wlog(`WATCHDOG: cancelled the running statement of ${cancelled.length} test session(s) (application ${CONC_APP}): ${JSON.stringify(cancelled.map((x) => x.pid))}`);
        if (!(await waitExit(CANCEL_GRACE_MS))) {
          wlog(`WATCHDOG: the script did not finish within ${CANCEL_GRACE_MS / 1000}s of the cancellation; ending its remaining test sessions.`);
          const gone = await bounded(stopTestSessions(c, 'terminate'), DIAG_TIMEOUT_MS, 'ending test sessions');
          wlog(`WATCHDOG: ended ${gone.length} test session(s): ${JSON.stringify(gone.map((x) => x.pid))}`);
          if (!(await waitExit(TERMINATE_GRACE_MS))) { wlog('WATCHDOG: stopping the script process.'); p.kill(); await waitExit(KILL_GRACE_MS); }
        }
      } catch (e) {
        wlog(`WATCHDOG: diagnostics or cancellation could not be completed (${String(e.message || e)}); stopping the script process.`);
        if (!exited) { p.kill(); await waitExit(KILL_GRACE_MS); }
      } finally { if (c) await c.end().catch(() => {}); }
      try { wlog('WATCHDOG: ' + await bounded(remainingSyntheticRecords(), DIAG_TIMEOUT_MS, 'checking for remaining records')); }
      catch (e) { wlog(`WATCHDOG: could not check for remaining synthetic records (${String(e.message || e)}); check with step 32 after a reset or run the residual check.`); }
      wlog('WATCHDOG: RESULT: FAILED (a watchdog timeout is never a pass).');
    };
    const timer = setInterval(() => {
      if (exited || watchdogFired || Date.now() - lastOutput < WATCHDOG_MS) return;
      watchdogFired = true; watchdogDone = watchdog().catch((e) => wlog(`WATCHDOG: internal error: ${String(e.message || e)}`));
      watchdogDone.then(() => { if (!settled && !exited) { p.kill(); } setTimeout(() => finish('FAIL'), KILL_GRACE_MS); });
    }, 1000);
    p.on('close', (code) => { exited = true; watchdogDone.then(() => finish(watchdogFired || code !== 0 ? 'FAIL' : 'PASS')); });
    p.on('error', (e) => { out += String(e); finish('FAIL'); });
  });
}
const RESIDUAL = path.join(TOOLS_DIR, 'sql', 'residual_check.sql');
const NOT_RUN_PHASE2 =['Phase 2 reporting assertions (tests/sql/customer_refunds_phase2_reporting.sql)', 'Phase 2 is not built yet; the assertions stay pending and are not weakened'];

// ====================================================================================================== stages
if (stage === 'baseline') {
  await step('Safety checks (local host, database name, environment marker, Phase 1 not applied)', () => preflight(true));
  await step('Schema, security and privileges match the production fingerprint', () => fingerprint());
  await suite('Auth shim behaviour', path.join(TOOLS_DIR, 'sql', 'shim_behaviour.sql'));
  await suite('security_privileges (ORIGINAL pre-migration version)', path.join(TOOLS_DIR, 'baseline-suites', 'security_privileges.original.sql'));
  for (const f of existingSuites()) await suite(`Existing suite: ${f}`, path.join(SQL_DIR, f));
  await suite('No leftover test data after the suites (all tables empty)', RESIDUAL);
  rep.notRun('Apply customer refund Phase 1 migration', 'not requested: run 5-Apply-Phase1-And-Test.bat after the baseline is reviewed');
  rep.notRun('Phase 1 suite, post-migration regression, concurrency test, rollback test', 'depend on the migration being applied');
  rep.notRun(...NOT_RUN_PHASE2);
}

if (stage === 'phase1') {
  await step('Safety checks (local host, database name, environment marker, Phase 1 not applied)', () => preflight(true));
  await step('Baseline still matches the production fingerprint before applying', () => fingerprint());
  await suite('No leftover data in the database before applying (all tables empty)', RESIDUAL);
  await step('Apply Phase 1 migration (one transaction)', () => runScript(pw, MIGRATION));
  await suite('Phase 1 suite: tests/sql/customer_refunds_phase1.sql', path.join(SQL_DIR, 'customer_refunds_phase1.sql'));
  await suite('security_privileges (current version, includes the two new refund functions)', path.join(SQL_DIR, 'security_privileges.sql'));
  for (const f of existingSuites()) await suite(`Regression after migration: ${f}`, path.join(SQL_DIR, f));
  await step('Concurrent two-session tests (customer_refunds_concurrency.mjs)', concurrency);
  await suite('Concurrency test cleaned up after itself (all tables empty)', RESIDUAL);
  rep.notRun(...NOT_RUN_PHASE2);
}

if (stage === 'rollback') {
  // ---- what must differ from production after a rollback: EXACTLY these retained objects (nothing is excluded by pattern) ----
  const SQLD = path.join(TOOLS_DIR, 'sql');
  const FIX_SEEDED = path.join(SQLD, 'rollback_fixture_seeded.sql'), FIX_REFUND = path.join(SQLD, 'rollback_fixture_commit.sql');
  const FIX_VOID = path.join(SQLD, 'rollback_void_fixture_refund.sql'), HIST_PROTECT = path.join(SQLD, 'rollback_history_protection.sql'), ACCT_GUARD = path.join(SQLD, 'rollback_account_guard.sql');
  // the ORIGINAL ledger_posting suite (git blob fc64b7de, last changed in commit b1d1012) expects the nine pre-Phase-1 system accounts, so it is the one that applies after a rollback
  const BASELINE_SUITES = path.join(TOOLS_DIR, 'baseline-suites');
  const SEEDED = ['00000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000f3'], REFUND_USER = ['00000000-0000-4000-8000-0000000000f1'];
  const [R1, R2] = SEEDED;
  const REFUSED = /rollback refused: customer_refunds is not empty/;
  const st = {};
  const pass = (detail) => ({ status: 'PASS', detail });
  const verdict = (r) => ({ status: r.ok ? 'PASS' : 'FAIL', detail: r.detail });
  const snap = () => withDb((c) => fingerprintMap(c));
  const accountsOf = (ids) => withDb(async (c) => (await c.query(`select id, user_id, name, type, system_key, is_active, bank_account_id from public.accounts where user_id = any($1::uuid[]) order by user_id, name, id`, [ids])).rows);
  const historyRows = () => withDb(async (c) => (await c.query(`select * from public.payment_application_history order by id`)).rows);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const norm = (rows) => rows.map((a) => `${a.user_id}|${a.name}|${a.type}|${a.system_key ?? ''}|${a.is_active}`).sort();
  // synthetic users are removed in dependency order (bank accounts, then Plaid items, then users); the plaid_items -> users foreign key has no cascade
  const removeUsers = (ids) => withDb(async (c) => {
    await c.query('begin'); await c.query(`set local lock_timeout = '15s'`);
    try {
      const b = await c.query(`delete from public.bank_accounts where user_id = any($1::uuid[]) returning id`, [ids]);
      const pi = await c.query(`delete from public.plaid_items where user_id = any($1::uuid[]) returning id`, [ids]);
      const us = await c.query(`delete from auth.users where id = any($1::uuid[]) returning id`, [ids]);
      await c.query('commit');
      return pass(`removed ${b.rowCount} bank account(s), ${pi.rowCount} Plaid item(s), ${us.rowCount} synthetic user(s)`);
    } catch (e) { await c.query('rollback').catch(() => {}); return { status: 'FAIL', detail: `${e.code || ''} ${e.message}` }; }
  });
  const refusal = async () => { const r = await runScript(pw, ROLLBACK); return r.status === 'FAIL' && REFUSED.test(r.detail) ? pass('refused as designed: ' + r.detail.split('\n')[0]) : { status: 'FAIL', detail: 'expected "rollback refused: customer_refunds is not empty"; got: ' + r.status + ' ' + r.detail }; };
  const everything = () => withDb(async (c) => ({ fp: await fingerprintMap(c), data: await dataDigest(c) }));

  const everythingIn = async (c) => ({ fp: await fingerprintMap(c), data: await dataDigest(c) });
  // The rollback must REFUSE when a sales_refunds account has journal activity. The activity is created inside a transaction that is always rolled back;
  // the real rollback file runs under a savepoint; a refused attempt must change neither the schema nor any row.
  const refuseRollbackWhen = (name, mutateSql, expect) => step(name, () => withDb(async (c) => {
    const base = await everythingIn(c);
    await c.query('begin');
    let detail;
    try {
      try { await c.query(mutateSql); } catch (e) { throw new Error('SETUP FAILED: the state could not be created, so the rollback was not tried: ' + (e.message || e)); }
      const mutated = await everythingIn(c);
      await c.query('savepoint rollback_attempt');
      let err = null;
      try { await c.query(readSql(ROLLBACK)); } catch (e) { err = e; }
      if (!err) throw new Error('the rollback did NOT refuse (it ran to the end; everything was rolled back)');
      await c.query('rollback to savepoint rollback_attempt');
      const after = await everythingIn(c);
      const a = checkSameFingerprint(mutated.fp, after.fp, 'before the attempt', 'after the refused attempt'), b = checkSameDigest(mutated.data, after.data, 'before the attempt', 'after the refused attempt');
      if (!expect.test(err.message)) throw new Error(`refused, but with an unexpected message (expected ${expect}): ${err.message}`);
      if (!a.ok || !b.ok) throw new Error('the refused rollback changed something:\n' + a.detail + '\n' + b.detail);
      detail = 'refused: ' + err.message.split('\n')[0].slice(0, 300);
    } finally { await c.query('rollback').catch(() => {}); }
    const back = await everythingIn(c);
    const a = checkSameFingerprint(base.fp, back.fp, 'starting state', 'after rolling the test state back'), b = checkSameDigest(base.data, back.data, 'starting state', 'after rolling the test state back');
    if (!a.ok || !b.ok) return { status: 'FAIL', detail: 'the test state was not fully rolled back:\n' + a.detail + '\n' + b.detail };
    return pass(detail + '. The refused attempt changed no schema object and no row (the temporary guard replacement never survived); the database equals its starting state.');
  }));
  // ---- A. clean start ----
  await step('A1 Safety checks (local host, database name, environment marker, Phase 1 not applied)', () => preflight(true));
  await step('A2 Baseline matches all production fingerprint entries before the test', () => fingerprint());
  await suite('A3 No leftover data before the test (all tables empty)', RESIDUAL);
  // ---- B. first application ----
  await step('B1 Apply Phase 1 (first application)', () => runScript(pw, MIGRATION));
  await step('B2 Record the schema fingerprint after the first application (S1)', async () => { st.S1 = await snap(); return pass(`captured ${st.S1.size} fingerprint entries`); });
  // ---- C. committed synthetic data: seeded users, one with the name collision, with allocation history ----
  await step('C1 Commit two seeded synthetic users with allocation history (one has a user-created "Sales Refunds & Adjustments")', () => runScript(pw, FIX_SEEDED));
  await step('C2 Capture the accounts and the history before the rollback and check the fixtures are what the test needs', async () => {
    st.accBefore = await accountsOf(SEEDED); st.histBefore = await historyRows(); st.dataBefore = await withDb((c) => dataDigest(c));
    const sr = (u) => st.accBefore.filter((a) => a.user_id === u && a.system_key === 'sales_refunds');
    const own = st.accBefore.filter((a) => a.user_id === R2 && a.system_key === null && a.name === 'Sales Refunds & Adjustments' && a.type === 'expense');
    const kinds = (u) => new Set(st.histBefore.filter((h) => h.user_id === u).map((h) => h.end_event));
    const problems = [];
    if (!(sr(R1).length === 1 && sr(R1)[0].name === 'Sales Refunds & Adjustments' && sr(R1)[0].type === 'income')) problems.push('user f2 should have exactly one income sales_refunds account named "Sales Refunds & Adjustments"');
    if (!(sr(R2).length === 1 && sr(R2)[0].name === 'Sales Refunds & Adjustments (system)')) problems.push('user f3 should have exactly one sales_refunds account named "Sales Refunds & Adjustments (system)"');
    if (own.length !== 1) problems.push('user f3 should own exactly one user-created expense account named "Sales Refunds & Adjustments"');
    if (!(kinds(R1).has('modified') && kinds(R1).has('deleted'))) problems.push('user f2 should have both modified and deleted history rows');
    if (!kinds(R2).has('modified')) problems.push('user f3 should have a modified history row');
    return problems.length ? { status: 'FAIL', detail: problems.join('\n') } : pass(`${st.accBefore.length} accounts and ${st.histBefore.length} history rows captured for the two users`);
  });
  await refuseRollbackWhen('C3 Rollback REFUSES when a sales_refunds system account has journal activity (state created in a transaction that is rolled back)',
    `do $$ declare e uuid := gen_random_uuid(); u constant uuid := '00000000-0000-4000-8000-0000000000f2'; a uuid; b uuid; begin
       select id into a from public.accounts where user_id = u and system_key = 'sales_refunds'; select id into b from public.accounts where user_id = u and system_key = 'income';
       insert into public.journal_entries (id, user_id, entry_date, source_type) values (e, u, '2026-06-20', 'manual');
       insert into public.journal_lines (entry_id, user_id, account_id, debit_cents, credit_cents) values (e, u, a, 100, 0), (e, u, b, 0, 100); end $$;`,
    /sales_refunds system account has journal activity/);
  // ---- D/E. first rollback (no refund exists) ----
  await step('D1 Run the rollback (no refund exists yet)', () => runScript(pw, ROLLBACK));
  await step('E1 After rollback: ALL production fingerprint entries match except exactly the enumerated retained objects (append-only trigger and function included)', async () => verdict(checkExactDifferences(await snap(), RETAINED)));
  await step('E2 After rollback: sales_refunds accounts removed, every other account of both users untouched (including the user-created same-named account)', async () => {
    const after = await accountsOf(SEEDED); const want = st.accBefore.filter((a) => a.system_key !== 'sales_refunds');
    const own = after.filter((a) => a.user_id === R2 && a.system_key === null && a.name === 'Sales Refunds & Adjustments' && a.type === 'expense');
    const ok = same(after, want) && !after.some((a) => a.system_key === 'sales_refunds') && own.length === 1;
    return ok ? pass(`${after.length} accounts remain; the ${st.accBefore.length - after.length} sales_refunds accounts are gone`) : { status: 'FAIL', detail: `expected ${want.length} unchanged accounts, found ${after.length}\nbefore: ${JSON.stringify(want)}\nafter:  ${JSON.stringify(after)}` };
  });
  await step('E3 After rollback: every historical allocation record is present with its original values', async () => {
    const after = await historyRows();
    return st.histBefore.length > 0 && same(after, st.histBefore) ? pass(`${after.length} history rows identical (all columns) to before the rollback`) : { status: 'FAIL', detail: `before ${st.histBefore.length} rows, after ${after.length}\n${JSON.stringify(st.histBefore)}\n${JSON.stringify(after)}` };
  });
  await suite('E4 After rollback: history stays protected (owner and service_role cannot update or delete it; signed-in and anonymous users cannot write it)', HIST_PROTECT);
  await step('E5 After rollback: no table other than accounts changed (every row identical; customer_refunds existed and was empty; accounts compared separately in E2)', async () => {
    const after = await withDb((c) => dataDigest(c)); const bad = [];
    for (const [t, v] of Object.entries(st.dataBefore)) {
      if (t === 'public.accounts') continue;
      if (!(t in after)) { if (t === 'public.customer_refunds' && v === '0:empty') continue; bad.push(`${t}: present before (${v}), absent after`); continue; }
      if (after[t] !== v) bad.push(`${t}: ${v} before, ${after[t]} after`);
    }
    for (const t of Object.keys(after)) if (!(t in st.dataBefore)) bad.push(`${t}: new table after the rollback`);
    return bad.length ? { status: 'FAIL', detail: bad.join('\n') } : pass(`${Object.keys(after).length} tables identical row for row (accounts excluded by name only; its rows are checked in E2)`);
  });
  await suite('E6 After rollback: ordinary system-account deletion is still refused and accounts_guard() is the baseline guard', ACCT_GUARD);
  // ---- F. re-apply over the retained structures, with history rows present ----
  await step('F1 Re-apply Phase 1 over the retained history table, trigger, function and column', () => runScript(pw, MIGRATION));
  await step('F2 Fingerprint after re-application is identical to the first application in every entry (S1 = S2)', async () => verdict(checkSameFingerprint(st.S1, await snap(), 'after first application', 'after re-application')));
  await step('F3 Re-application did not delete, change or duplicate any history row', async () => { const h = await historyRows(); return same(h, st.histBefore) ? pass(`${h.length} history rows identical to before`) : { status: 'FAIL', detail: `before ${st.histBefore.length} rows, now ${h.length}` }; });
  await step('F4 Re-seeding the two users twice recreates exactly one sales_refunds account each, with no duplicate accounts, and touches no other account', async () => {
    await withDb(async (c) => { for (const u of SEEDED) { await c.query('select public.seed_chart_of_accounts($1)', [u]); await c.query('select public.seed_chart_of_accounts($1)', [u]); } });
    const after = await accountsOf(SEEDED);
    const keep = (rows) => rows.filter((a) => a.system_key !== 'sales_refunds').map((a) => a.id).sort();
    const ok = same(norm(after), norm(st.accBefore)) && same(keep(after), keep(st.accBefore)) && after.filter((a) => a.system_key === 'sales_refunds').length === 2;
    return ok ? pass(`${after.length} accounts: same names, types and keys as before the rollback; all pre-existing account ids unchanged`) : { status: 'FAIL', detail: `before: ${JSON.stringify(norm(st.accBefore))}\nafter:  ${JSON.stringify(norm(after))}` };
  });
  await suite('F5 After re-application: history is still protected', HIST_PROTECT);
  await suite('F6 After re-application: system accounts are still protected and accounts_guard() is the baseline guard', ACCT_GUARD);
  // ---- G. remove the seeded users ----
  await step('G1 Remove the two seeded synthetic users (bank accounts, Plaid items, then users)', () => removeUsers(SEEDED));
  await suite('G2 All tables empty again', RESIDUAL);
  // ---- H/I. second rollback on a clean database, then the original regression and security suites ----
  await step('H1 Run the rollback again (clean database, no refund)', () => runScript(pw, ROLLBACK));
  await step('H2 After the second rollback: exactly the enumerated retained differences again', async () => verdict(checkExactDifferences(await snap(), RETAINED)));
  await suite('H3 After the second rollback: system accounts are still protected and accounts_guard() is the baseline guard', ACCT_GUARD);
  await suite('I1 security_privileges (ORIGINAL version) after rollback', path.join(TOOLS_DIR, 'baseline-suites', 'security_privileges.original.sql'));
  for (const f of existingSuites()) await suite(`I2 Regression after rollback: ${f}${f === 'ledger_posting.sql' ? ' (ORIGINAL pre-Phase-1 version from git: nine system accounts)' : ''}`, f === 'ledger_posting.sql' ? path.join(BASELINE_SUITES, 'ledger_posting.original.sql') : path.join(SQL_DIR, f));
  await suite('I3 All tables empty after the regression suites', RESIDUAL);
  // ---- J. second re-application ----
  await step('J1 Re-apply Phase 1 again', () => runScript(pw, MIGRATION));
  await step('J2 Fingerprint after the second re-application is identical to the first application (S1 = S3)', async () => verdict(checkSameFingerprint(st.S1, await snap(), 'after first application', 'after second re-application')));
  await suite('J3 Phase 1 suite on the re-applied database: tests/sql/customer_refunds_phase1.sql', path.join(SQL_DIR, 'customer_refunds_phase1.sql'));
  await suite('J4 security_privileges (current version) on the re-applied database', path.join(SQL_DIR, 'security_privileges.sql'));
  await suite('J5 ledger_posting (current Phase 1 version, ten system accounts) on the re-applied database', path.join(SQL_DIR, 'ledger_posting.sql'));
  await suite('J6 After the second re-application: system accounts are still protected and accounts_guard() is the baseline guard', ACCT_GUARD);
  // ---- K. the rollback must refuse once a refund exists, and a refusal must change nothing ----
  await step('K1 Commit a synthetic user, payment and ACTIVE customer refund', () => runScript(pw, FIX_REFUND));
  await step('K2 Capture the complete schema fingerprint and a checksum of every table (before the refused rollback, active refund)', async () => { st.X1 = await everything(); return pass(`${st.X1.fp.size} fingerprint entries, ${Object.keys(st.X1.data).length} tables`); });
  await step('K3 Rollback REFUSES while an active refund exists', refusal);
  await step('K4 The refused rollback changed nothing: schema fingerprint and every table are identical', async () => { const x = await everything(); const a = checkSameFingerprint(st.X1.fp, x.fp, 'before', 'after'), b = checkSameDigest(st.X1.data, x.data, 'before', 'after'); return { status: a.ok && b.ok ? 'PASS' : 'FAIL', detail: a.detail + '\n' + b.detail }; });
  await step('K5 Void the refund (the row, its entries and its reversal remain)', () => runScript(pw, FIX_VOID));
  await step('K6 Confirm the voided refund still exists with a reversal, then capture the full state again', async () => {
    const r = await withDb(async (c) => (await c.query(`select (select count(*)::int from public.customer_refunds) as refunds, (select count(*)::int from public.customer_refunds where voided_at is not null) as voided,
        (select count(*)::int from public.journal_entries where source_type = 'customer_refund') as entries, (select count(*)::int from public.journal_entries where source_type = 'customer_refund' and reverses_entry_id is not null) as reversals`)).rows[0]);
    st.Y1 = await everything();
    return r.refunds === 1 && r.voided === 1 && r.entries === 2 && r.reversals === 1 ? pass(`1 refund (voided), ${r.entries} journal entries including ${r.reversals} reversal`) : { status: 'FAIL', detail: JSON.stringify(r) };
  });
  await step('K7 Rollback REFUSES while only a VOIDED refund exists (fix forward)', refusal);
  await step('K8 The second refused rollback also changed nothing', async () => { const x = await everything(); const a = checkSameFingerprint(st.Y1.fp, x.fp, 'before', 'after'), b = checkSameDigest(st.Y1.data, x.data, 'before', 'after'); return { status: a.ok && b.ok ? 'PASS' : 'FAIL', detail: a.detail + '\n' + b.detail }; });
  await step('K9 Remove the refund fixture user', () => removeUsers(REFUND_USER));
  await suite('K10 All tables empty at the end (Phase 1 stays applied)', RESIDUAL);
  rep.notRun('Coverage limits (documented, not testable without disabling constraints)', 'the rollback pre-flight branches for a bank-match reference and for a customer_refund journal entry cannot be reached without a refund row, which the first branch already refuses; an owner or superuser who can drop the history triggers, alter the table or set session_replication_role can still remove the protection (a documented limit of any in-database protection)');
}


if (stage === 'refusals') {
  const SQLD = path.join(TOOLS_DIR, 'sql');
  const FIX_SEEDED = path.join(SQLD, 'rollback_fixture_seeded.sql'), HIST_PROTECT = path.join(SQLD, 'rollback_history_protection.sql');
  const SEEDED = ['00000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000f3'];
  const pass = (detail) => ({ status: 'PASS', detail });
  const verdict = (r) => ({ status: r.ok ? 'PASS' : 'FAIL', detail: r.detail });
  const everything = async (c) => ({ fp: await fingerprintMap(c), data: await dataDigest(c) });
  const removeUsers = (ids) => withDb(async (c) => {
    await c.query('begin'); await c.query(`set local lock_timeout = '15s'`);
    try {
      const b = await c.query(`delete from public.bank_accounts where user_id = any($1::uuid[]) returning id`, [ids]);
      const pi = await c.query(`delete from public.plaid_items where user_id = any($1::uuid[]) returning id`, [ids]);
      const us = await c.query(`delete from auth.users where id = any($1::uuid[]) returning id`, [ids]);
      await c.query('commit');
      return pass(`removed ${b.rowCount} bank account(s), ${pi.rowCount} Plaid item(s), ${us.rowCount} synthetic user(s)`);
    } catch (e) { await c.query('rollback').catch(() => {}); return { status: 'FAIL', detail: `${e.code || ''} ${e.message}` }; }
  });
  // One refusal case. The odd state is created inside a transaction; the REAL migration file is then run under a savepoint and must fail with the
  // expected message; the schema fingerprint and a checksum of every table must be identical before and after that refused attempt; finally the whole
  // transaction is rolled back and the database must equal its starting state. No constraint or trigger is disabled. If the migration were to succeed,
  // it too is rolled back, and the case FAILS.
  const refuse = (name, mutateSql, expect) => step(name, () => withDb(async (c) => {
    const base = await everything(c);
    await c.query('begin');
    let detail;
    try {
      try { await c.query(mutateSql); } catch (e) { throw new Error('SETUP FAILED: the odd state could not be created, so the migration was not tried: ' + (e.message || e)); }
      const mutated = await everything(c);
      await c.query('savepoint refusal_attempt');
      let err = null;
      try { await c.query(readSql(MIGRATION)); } catch (e) { err = e; }
      if (!err) throw new Error('the migration did NOT refuse this state (it ran to the end; everything was rolled back)');
      await c.query('rollback to savepoint refusal_attempt');
      const after = await everything(c);
      const a = checkSameFingerprint(mutated.fp, after.fp, 'before the attempt', 'after the refused attempt'), b = checkSameDigest(mutated.data, after.data, 'before the attempt', 'after the refused attempt');
      if (!expect.test(err.message)) throw new Error(`refused, but with an unexpected message (expected ${expect}): ${err.message}`);
      if (!a.ok || !b.ok) throw new Error('the refused migration changed something:\n' + a.detail + '\n' + b.detail);
      detail = 'refused: ' + err.message.split('\n')[0].slice(0, 300);
    } finally { await c.query('rollback').catch(() => {}); }
    const back = await everything(c);
    const a = checkSameFingerprint(base.fp, back.fp, 'starting state', 'after rolling the odd state back'), b = checkSameDigest(base.data, back.data, 'starting state', 'after rolling the odd state back');
    if (!a.ok || !b.ok) return { status: 'FAIL', detail: 'the odd state was not fully rolled back:\n' + a.detail + '\n' + b.detail };
    return pass(detail + '. The refused attempt changed no schema object and no row; the odd state was rolled back and the database equals its starting state.');
  }));
  const NOOP = `create function public._bcb_refusal_noop() returns trigger language plpgsql as $$ begin return new; end $$;`;
  const STUB = (name, args = '') => `create function public.${name}(${args}) returns void language sql as 'select 1';`;
  const PARTIAL = /unexpected partial Phase 1 state/, ONLY_ONE = /only one of the retained audit structures exists/, NOT_EXPECTED = /retained public\.payment_application_history is not what this migration creates/;
  const HIST = 'public.payment_application_history';

  // ---- A. odd states on the baseline database (Phase 1 absent) ----
  await step('A1 Safety checks (local host, database name, environment marker, Phase 1 not applied)', () => preflight(true));
  await step('A2 Baseline matches all production fingerprint entries', () => fingerprint());
  await suite('A3 All tables empty before the tests', RESIDUAL);
  await refuse('A4 Refuses: customer_refunds already exists (already applied)', `create table public.customer_refunds (id int);`, /customer refunds are already applied/);
  await refuse('A5 Refuses partial state: a public Phase 1 function (void_customer_refund) already exists', STUB('void_customer_refund', 'p uuid'), PARTIAL);
  await refuse('A6 Refuses partial state: an internal Phase 1 function (_check_customer_refund) already exists, with a different signature', STUB('_check_customer_refund', 'p uuid, q text'), PARTIAL);
  await refuse('A7 Refuses partial state: a Phase 1 trigger name (payments_0_refund_guard) already exists on payments', NOOP + `create trigger payments_0_refund_guard before insert on public.payments for each row execute function public._bcb_refusal_noop();`, PARTIAL);
  await refuse('A8 Refuses partial state: bank_matches.customer_refund_id already exists', `alter table public.bank_matches add column customer_refund_id uuid;`, PARTIAL);
  await refuse('A9 Refuses partial state: the journal source type check already allows customer_refund',
    `do $$ declare d text; begin select pg_get_constraintdef(oid) into d from pg_constraint where conrelid = 'public.journal_entries'::regclass and conname = 'journal_entries_source_type_check';
       execute 'alter table public.journal_entries drop constraint journal_entries_source_type_check';
       execute 'alter table public.journal_entries add constraint journal_entries_source_type_check ' || regexp_replace(d, 'ARRAY\\[', 'ARRAY[''customer_refund''::text, '); end $$;`, PARTIAL);
  await refuse('A10 Refuses partial state: an account with system key sales_refunds already exists',
    `insert into auth.users (id, email, aud, role) values ('00000000-0000-4000-8000-0000000000e1', 'refusal-case@example.invalid', 'authenticated', 'authenticated');
     insert into public.accounts (user_id, name, type, system_key) values ('00000000-0000-4000-8000-0000000000e1', 'Sales Refunds & Adjustments', 'income', 'sales_refunds');`, PARTIAL);
  await refuse('A11 Refuses: payment_application_history exists but payment_applications.valid_from does not', `create table ${HIST} (id int);`, ONLY_ONE);
  await refuse('A12 Refuses: valid_from exists but payment_application_history does not', `alter table public.payment_applications add column valid_from timestamptz;`, ONLY_ONE);
  await refuse('A13 Refuses: both exist but the history table is not the expected one', `create table ${HIST} (id int); alter table public.payment_applications add column valid_from timestamptz default now();`, NOT_EXPECTED);
  await refuse('A14 Refuses: a stray _tg_history_append_only() with the wrong body', `create function public._tg_history_append_only() returns trigger language plpgsql security definer as $$ begin return new; end $$;`, /_tg_history_append_only\(\) is not the expected one/);
  await refuse('A15 Refuses: a stray _tg_history_no_truncate() with the wrong body', `create function public._tg_history_no_truncate() returns trigger language plpgsql security definer as $$ begin return null; end $$;`, /_tg_history_no_truncate\(\) is not the expected one/);
  await suite('A16 All tables still empty', RESIDUAL);
  await step('A17 Baseline still matches production after all refusal cases', () => fingerprint());

  // ---- B. odd states on a database that holds what a rollback retains, with real history rows ----
  const st = {};
  await step('B1 Apply Phase 1 and capture the schema fingerprint (S1)', async () => { const r = await runScript(pw, MIGRATION); if (r.status === 'PASS') st.S1 = await withDb((c) => fingerprintMap(c)); return r; });
  await step('B2 Commit two seeded users with allocation history, then roll Phase 1 back', async () => { const a = await runScript(pw, FIX_SEEDED); return a.status === 'PASS' ? runScript(pw, ROLLBACK) : a; });
  await step('B3 After rollback: only the enumerated retained differences remain, and history rows exist', async () => withDb(async (c) => {
    const n = (await c.query('select count(*)::int as n from public.payment_application_history')).rows[0].n;
    const r = checkExactDifferences(await fingerprintMap(c), RETAINED);
    return n > 0 ? verdict(r) : { status: 'FAIL', detail: 'no history rows exist to protect; ' + r.detail };
  }));
  await refuse('B4 Refuses: retained history table has an extra column', `alter table ${HIST} add column extra_note text;`, NOT_EXPECTED);
  await refuse('B5 Refuses: retained history table is missing a column', `alter table ${HIST} drop column payment_date;`, NOT_EXPECTED);
  await refuse('B6 Refuses: a retained index is missing', `drop index public.payment_application_history_invoice_idx;`, NOT_EXPECTED);
  await refuse('B7 Refuses: the retained end_event check is missing', `alter table ${HIST} drop constraint payment_application_history_end_event_check;`, NOT_EXPECTED);
  await refuse('B8 Refuses: row level security is off on the retained table', `alter table ${HIST} disable row level security;`, NOT_EXPECTED);
  await refuse('B9 Refuses: the retained select policy is missing', `drop policy payment_application_history_select_own on ${HIST};`, NOT_EXPECTED);
  await refuse('B10 Refuses: signed-in users were given insert on the retained table', `grant insert on ${HIST} to authenticated;`, NOT_EXPECTED);
  await refuse('B11 Refuses: service_role holds TRUNCATE on the retained table', `grant truncate on ${HIST} to service_role;`, NOT_EXPECTED);
  await refuse('B12 Refuses: the retained append-only trigger is missing', `drop trigger payment_application_history_append_only on ${HIST};`, NOT_EXPECTED);
  await refuse('B13 Refuses: the retained TRUNCATE guard trigger is missing', `drop trigger payment_application_history_no_truncate on ${HIST};`, NOT_EXPECTED);
  await refuse('B14 Refuses: the retained append-only function was altered',
    `create or replace function public._tg_history_append_only() returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $f$ begin return new; end $f$;`, /_tg_history_append_only\(\) is not the expected one/);
  await refuse('B15 Refuses: the retained TRUNCATE guard function was altered',
    `create or replace function public._tg_history_no_truncate() returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $f$ begin return null; end $f$;`, /_tg_history_no_truncate\(\) is not the expected one/);
  await refuse('B16 Refuses: the retained append-only function is no longer security definer', `alter function public._tg_history_append_only() security invoker;`, /_tg_history_append_only\(\) is not the expected one/);
  await refuse('B17 Refuses: the retained valid_from column has the wrong type', `alter table public.payment_applications alter column valid_from type timestamp;`, /valid_from is not timestamptz, nullable, default now\(\)/);
  await refuse('B18 Refuses: the retained valid_from column lost its default', `alter table public.payment_applications alter column valid_from drop default;`, /valid_from is not timestamptz, nullable, default now\(\)/);
  await refuse('B19 Refuses a partial Phase 1 function even though the retained structures are fine (history rows must stay untouched)', STUB('record_customer_refund', 'p uuid'), PARTIAL);
  await refuse('B20 Refuses: customer_refunds exists on top of the retained structures', `create table public.customer_refunds (id int);`, /customer refunds are already applied/);

  // ---- C. positive control: with everything intact the migration is accepted, and history is untouched ----
  await step('C1 Control: re-applying over the intact retained structures succeeds', async () => {
    const before = await withDb(async (c) => (await c.query('select count(*)::int as n, coalesce(md5(string_agg(h::text, \'|\' order by h.id)), \'empty\') as h from public.payment_application_history h')).rows[0]);
    st.hist = before; return runScript(pw, MIGRATION);
  });
  await step('C2 Control: fingerprint equals the first application (S1) and the history rows are unchanged', async () => withDb(async (c) => {
    const r = checkSameFingerprint(st.S1, await fingerprintMap(c), 'first application', 'after re-application');
    const h = (await c.query('select count(*)::int as n, coalesce(md5(string_agg(h::text, \'|\' order by h.id)), \'empty\') as h from public.payment_application_history h')).rows[0];
    return h.n === st.hist.n && h.h === st.hist.h ? verdict(r) : { status: 'FAIL', detail: `history changed: ${st.hist.n} rows before, ${h.n} after` };
  }));
  await suite('C3 History still protected after the control re-application (including TRUNCATE)', HIST_PROTECT);
  await step('C4 Remove the seeded users', () => removeUsers(SEEDED));
  await suite('C5 All tables empty at the end (Phase 1 stays applied)', RESIDUAL);
  rep.notRun('Not testable without disabling constraints or triggers (documented)', 'the migration post-check that retained history rows are unchanged cannot be made to fail (nothing in the migration touches them, and altering history rows would require defeating the append-only trigger); the rollback pre-flight branches for a bank-match reference and a customer_refund journal entry are unreachable independently of a refund row; the section-12 check that a new history table starts empty cannot be reached for the same reason; a disabled (rather than dropped) audit trigger is not simulated');
}


if (stage === 'rollback-concurrency') {
  const SQLD = path.join(TOOLS_DIR, 'sql');
  const FIX_SEEDED = path.join(SQLD, 'rollback_fixture_seeded.sql'), HIST_PROTECT = path.join(SQLD, 'rollback_history_protection.sql'), ACCT_GUARD = path.join(SQLD, 'rollback_account_guard.sql');
  const SEEDED = ['00000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000f3'];
  const U_BLOCKED = '00000000-0000-4000-8000-0000000000d2', U_ADV = '00000000-0000-4000-8000-0000000000d3', U_PROV = '00000000-0000-4000-8000-0000000000d1';
  const U_LOCK = '00000000-0000-4000-8000-0000000000d4', U_DL = '00000000-0000-4000-8000-0000000000d5';       // B2 lock holder; B3 diagnostic (created inside the competing transaction, as in the first run)
  const EXTRA = [U_BLOCKED, U_ADV, U_PROV];
  const ALL_SYNTHETIC = [...SEEDED, ...EXTRA, U_LOCK, U_DL];
  const pass = (detail) => ({ status: 'PASS', detail });
  const fail = (detail) => ({ status: 'FAIL', detail });
  const verdict = (r) => ({ status: r.ok ? 'PASS' : 'FAIL', detail: r.detail });
  const settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const waitFor = async (what, fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { if (await fn()) return; if (Date.now() > end) throw new Error('timed out after ' + ms / 1000 + 's waiting for: ' + what); await sleepMs(50); } };

  // ---- sessions: tracked by the session kit (error listeners, identity-checked cleanup, verified); see lib/sessions.mjs ----
  const newSession = () => kit.open('test session', TEST_APP);
  const scenario = makeScenario({ kit, step, rep, apps: [TEST_APP] });
  // every ordinary step also fails if any connection reported an unexpected error while it ran
  const gstep = (name, fn) => step(name, async () => { const r = await fn(); const u = kit.drainUnexpected(); return u.length ? { status: 'FAIL', detail: `unexpected connection error(s) during this step: ${u.map((x) => `${x.label} pid ${x.pid} ${x.code} ${x.message}`).join(' | ')}\n(step result before that: ${r.status} ${r.detail || ''})` } : r; });
  const gsuite = (label, file) => gstep(label, () => runSuite(pw, file));
  // the observer: one idle session, used only for short queries (never while the rollback is in its final statement)
  let obs = null;
  const q = (sql, args) => obs.query(sql, args).then((r) => r.rows);
  const waiting = async (pid, rel) => (await q(`select 1 from pg_locks l join pg_class c on c.oid = l.relation where l.pid = $1 and not l.granted and c.relname = $2 and c.relnamespace = 'public'::regnamespace`, [pid, rel])).length > 0;
  const holds = async (pid, rel, mode) => (await q(`select 1 from pg_locks l join pg_class c on c.oid = l.relation where l.pid = $1 and l.granted and l.mode = $3 and c.relname = $2 and c.relnamespace = 'public'::regnamespace`, [pid, rel, mode])).length > 0;
  const waitingOn = async (pid, schema, rel) => (await q(`select 1 from pg_locks l join pg_class c on c.oid = l.relation join pg_namespace n on n.oid = c.relnamespace where l.pid = $1 and not l.granted and n.nspname = $2 and c.relname = $3`, [pid, schema, rel])).length > 0;
  // what a session is waiting for, and who blocks it (live pg_locks / pg_blocking_pids; evidence for the lock analysis)
  const waitEvidence = async (pids) => q(`select l.pid, l.mode, n.nspname || '.' || c.relname as rel, pg_blocking_pids(l.pid) as blockers from pg_locks l join pg_class c on c.oid = l.relation join pg_namespace n on n.oid = c.relnamespace where not l.granted and l.pid = any($1::int[])`, [pids]);
  const heldModes = async (pid, schema, rel) => (await q(`select l.mode from pg_locks l join pg_class c on c.oid = l.relation join pg_namespace n on n.oid = c.relnamespace where l.pid = $1 and l.granted and n.nspname = $2 and c.relname = $3 order by 1`, [pid, schema, rel])).map((r) => r.mode);
  const waitingAdvisory = async (pid) => (await q(`select 1 from pg_locks where pid = $1 and locktype = 'advisory' and not granted`, [pid])).length > 0;
  const everything = async () => ({ fp: await fingerprintMap(obs), data: await dataDigest(obs) });
  const startRollback = async (timeout) => {
    const c = await newSession(); await c.query(`set bcb.rollback_lock_timeout = '${timeout}'`);
    const t0 = Date.now(); return { c, t0, pend: settle(c.query(readSql(ROLLBACK)).then(() => ({ ms: Date.now() - t0 }))) };
  };
  const accountsOf = async (ids) => (await q(`select id, user_id, name, type, system_key, is_active, bank_account_id from public.accounts where user_id = any($1::uuid[]) order by user_id, name, id`, [ids]));
  const historyRows = () => q('select * from public.payment_application_history order by id');
  const exceptKeys = (d, keys) => Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k)));
  const removeUsers = (ids) => withDb(async (c) => {
    await c.query('begin'); await c.query(`set local lock_timeout = '15s'`);
    try {
      const b = await c.query(`delete from public.bank_accounts where user_id = any($1::uuid[]) returning id`, [ids]);
      const pi = await c.query(`delete from public.plaid_items where user_id = any($1::uuid[]) returning id`, [ids]);
      const us = await c.query(`delete from auth.users where id = any($1::uuid[]) returning id`, [ids]);
      await c.query('commit');
      return pass(`removed ${b.rowCount} bank account(s), ${pi.rowCount} Plaid item(s), ${us.rowCount} synthetic user(s)`);
    } catch (e) { await c.query('rollback').catch(() => {}); return fail(`${e.code || ''} ${e.message}`); }
  });
  const st = {};
  // an extra user is inserted inside the session's own transaction, so nothing is visible to anyone else until it commits
  const newUser = (c, u) => c.query(`insert into auth.users (id, email, aud, role) values ($1, $2, 'authenticated', 'authenticated')`, [u, 'rbc-' + u.slice(-4) + '@example.invalid']);
  // "nothing changed": schema fingerprint and every table identical to a captured state
  const unchangedSince = async (base, label) => { const x = await everything(); const a = checkSameFingerprint(base.fp, x.fp, 'before', 'after'), b = checkSameDigest(base.data, x.data, 'before', 'after'); return { ok: a.ok && b.ok, detail: label + '\n' + a.detail + '\n' + b.detail }; };
  // "Phase 1 is fully intact": the fingerprint equals the first application (S1), every table except accounts and auth.users is identical to the captured baseline, the seeded users' accounts and the history are unchanged
  const phase1Intact = async (label) => {
    const x = await everything();
    const a = checkSameFingerprint(st.S1, x.fp, 'first application', label);
    const b = checkSameDigest(exceptKeys(st.base.data, ['public.accounts', 'auth.users']), exceptKeys(x.data, ['public.accounts', 'auth.users']), 'before', label);
    const acc = same(await accountsOf(SEEDED), st.accBefore), hist = same(await historyRows(), st.histBefore);
    return { ok: a.ok && b.ok && acc && hist, x, detail: [a.detail, b.detail, `the seeded users' accounts are ${acc ? 'unchanged' : 'CHANGED'}`, `the ${st.histBefore.length} history rows are ${hist ? 'unchanged' : 'CHANGED'}`].join('\n') };
  };
  const verifyUnchanged = () => unchangedSince(st.base, 'comparison with the state before the scenario');
  const verifyIntact = () => phase1Intact('after the failed scenario');
  const lockTimeoutCase = (name, blockerSql, rel, timeout, expectMs) => scenario(name, async () => {
    const B = await newSession(); await B.query('begin'); await B.query(blockerSql);
    const RB = await startRollback(timeout);
    const r = await bounded(RB.pend, 90000, 'the rollback attempt');
    if (r.ok) return fail('the rollback completed although a conflicting lock was held; it should have timed out');
    const ms = Date.now() - RB.t0;
    if (r.e.code !== '55P03') return fail('expected a lock timeout (55P03), got ' + (r.e.code || '') + ' ' + r.e.message);
    if (ms < expectMs) return fail(`the rollback gave up after only ${ms} ms (the limit was ${timeout})`);
    await B.query('rollback');
    const u = await unchangedSince(st.base, 'after the timed-out rollback');
    return u.ok ? pass(`timed out with 55P03 after ${ms} ms (limit ${timeout}); ${rel ? 'the blocking lock was on ' + rel + '; ' : ''}the schema fingerprint and every table are identical to before the attempt`) : fail(u.detail);
  }, { verify: verifyUnchanged });

  await gstep('0 Safety checks (local host, database name, environment marker, Phase 1 not applied)', () => preflight(true));
  await gstep('1 Baseline matches all production fingerprint entries', () => fingerprint());
  await gsuite('2 All tables empty before the tests', RESIDUAL);
  await gstep('3 Apply Phase 1; capture the schema fingerprint (S1); commit two seeded users with allocation history', async () => {
    const a = await runScript(pw, MIGRATION); if (a.status !== 'PASS') return a;
    obs = await kit.open('observer', OBS_APP, { persistent: true });
    st.S1 = await fingerprintMap(obs);
    const b = await runScript(pw, FIX_SEEDED); if (b.status !== 'PASS') return b;
    st.accBefore = await accountsOf(SEEDED); st.histBefore = await historyRows(); st.base = await everything();
    return pass(`${st.S1.size} fingerprint entries; ${st.accBefore.length} accounts and ${st.histBefore.length} history rows for the two seeded users`);
  });

  // The users that scenarios B and C provision for are created and COMMITTED here, before any competing transaction starts. In the first run (20261223-194919) B1 created its user inside the
  // provisioning transaction; that open transaction held a lock on auth.users which the rollback (DROP TABLE customer_refunds) also needed, and the two deadlocked. That finding is kept as the
  // separate diagnostic B3; B1 and C1 now test what their titles say (a call waiting on accounts / on its advisory lock), with nothing else held by the provisioning session.
  await gstep('3b Create and COMMIT the synthetic users needed by scenarios B1, B2 and C1 before any competing transaction starts; re-capture the baseline', async () => {
    for (const u of [U_BLOCKED, U_ADV, U_LOCK]) await newUser(obs, u);
    const n = (await q('select count(*)::int as n from auth.users where id = any($1::uuid[])', [[U_BLOCKED, U_ADV, U_LOCK]]))[0].n;
    if (n !== 3) return fail(`expected 3 committed users, found ${n}`);
    st.base = await everything();
    return pass('3 users committed (outside any open transaction); baseline re-captured (schema fingerprint unchanged, auth.users now has them)');
  });

  // ---- A. lock timeouts: bounded wait, and a completely unchanged database ----
  await lockTimeoutCase('A1 Lock timeout while waiting for the accounts lock (a session holds a conflicting lock on accounts)', `lock table public.accounts in row exclusive mode`, 'accounts', '2s', 1500);
  await lockTimeoutCase('A2 Lock timeout while waiting for the customer_refunds lock (a session is reading it)', `select 1 from public.customer_refunds limit 1`, 'customer_refunds', '2s', 1500);
  await scenario('A3 Lock timeout LATE in the script: the rollback has already done most of its work when it times out, and everything is undone', async () => {
    const B = await newSession(); await B.query('begin'); await B.query(`select 1 from public.bank_matches limit 1`);
    const RB = await startRollback('3s');
    await waitFor('the rollback to be waiting for bank_matches (after its earlier work)', () => waiting(RB.c.bcbPid, 'bank_matches'));
    const r = await bounded(RB.pend, 90000, 'the rollback attempt');
    if (r.ok) return fail('the rollback completed although bank_matches was locked; it should have timed out');
    if (r.e.code !== '55P03') return fail('expected a lock timeout (55P03), got ' + (r.e.code || '') + ' ' + r.e.message);
    await B.query('rollback');
    const u = await unchangedSince(st.base, 'after the late timeout');
    return u.ok ? pass(`timed out (55P03) while waiting for bank_matches, after the earlier statements had run; the schema fingerprint and every table are identical to before the attempt`) : fail(u.detail);
  }, { verify: verifyUnchanged });

  // ---- B. provisioning attempted while the rollback holds its locks ----
  await scenario('B1 Provisioning attempted while the rollback holds its locks: the provisioning call waits, the rollback refuses atomically, the call then completes normally', async () => {
    const B = await newSession(); await B.query('begin'); await B.query(`select 1 from public.payments limit 1`);          // pauses the rollback at its first change, with its locks held
    const RB = await startRollback('60s');
    await waitFor('the rollback to hold its accounts lock and wait for payments', async () => (await waiting(RB.c.bcbPid, 'payments')) && (await holds(RB.c.bcbPid, 'accounts', 'ShareRowExclusiveLock')) && (await holds(RB.c.bcbPid, 'customer_refunds', 'AccessExclusiveLock')));
    const S = await newSession(); await S.query('begin');                                                                // the user already exists (committed in step 3b); S holds nothing the rollback needs
    const sp = settle(S.query('select public.seed_chart_of_accounts($1)', [U_BLOCKED]));
    await waitFor('the provisioning call to wait for the accounts lock', () => waiting(S.bcbPid, 'accounts'));
    await B.query('commit');                                                                                               // the rollback now runs to its final statement
    const r = await bounded(RB.pend, 90000, 'the rollback attempt');
    if (r.ok) return fail('the rollback completed while a provisioning call was waiting; it should have refused');
    if (!/other sessions are in a transaction or running a statement/.test(r.e.message)) return fail('refused, but with an unexpected message: ' + r.e.message);
    const sr = await bounded(sp, 60000, 'the provisioning call'); if (!sr.ok) return fail('the provisioning call failed after the refused rollback: ' + sr.e.message);
    await S.query('commit');
    const x = await everything();
    const a = checkSameFingerprint(st.S1, x.fp, 'first application', 'after the refused rollback'); if (!a.ok) return fail(a.detail);
    const b = checkSameDigest(exceptKeys(st.base.data, ['public.accounts', 'auth.users']), exceptKeys(x.data, ['public.accounts', 'auth.users']), 'before', 'after'); if (!b.ok) return fail(b.detail);
    const acc = await accountsOf(SEEDED), mine = await accountsOf([U_BLOCKED]);
    if (!same(acc, st.accBefore)) return fail('the seeded users\' accounts changed');
    if (!same(await historyRows(), st.histBefore)) return fail('history rows changed');
    if (mine.filter((x) => x.system_key).length !== 10 || mine.filter((x) => x.system_key === 'sales_refunds').length !== 1) return fail('the provisioned user does not have its ten system accounts: ' + JSON.stringify(mine.map((m) => m.system_key)));
    st.base = x;
    return pass(`the rollback refused ("${r.e.message.split('\n')[0].slice(0, 160)}"); Phase 1 is fully intact (fingerprint identical to S1), the waiting call then provisioned its user normally (10 system accounts, one sales_refunds), history and the other accounts unchanged`);
  }, { verify: verifyIntact });

  // B2: the lock the first run's deadlock depended on, shown on its own. An open transaction that has written to auth.users (any transaction that writes a table with a foreign key to it holds a lock there too)
  // makes the rollback wait, and the rollback gives up with a lock timeout. No second lock request is involved, so this cannot deadlock.
  await scenario('B2 A session holding a lock on auth.users makes the rollback wait for auth.users, the rollback times out (55P03) and changes nothing', async () => {
    const B = await newSession(); await B.query('begin'); await B.query(`update auth.users set email = email where id = $1`, [U_LOCK]);
    const bHeld = await heldModes(B.bcbPid, 'auth', 'users');
    if (!bHeld.length) return fail('the lock holder does not hold a lock on auth.users, so the scenario would prove nothing');
    const RB = await startRollback('3s');
    let finished = false; RB.pend.then(() => { finished = true; });
    const end = Date.now() + 20000; let seen = null;
    while (!seen && !finished && Date.now() < end) {
      if (await waitingOn(RB.c.bcbPid, 'auth', 'users')) seen = (await waitEvidence([RB.c.bcbPid])).find((e) => e.rel === 'auth.users') || null;
      else await sleepMs(25);
    }
    const r = await bounded(RB.pend, 60000, 'the rollback attempt');
    const ms = Date.now() - RB.t0;
    if (r.ok) return fail('the rollback completed although a session held a lock on auth.users');
    if (!seen) return fail('the rollback was never seen waiting for a lock on auth.users (it ended with ' + (r.e.code || '') + ' ' + r.e.message.split('\n')[0] + '); the lock analysis is NOT confirmed');
    if (r.e.code !== '55P03') return fail('expected a lock timeout (55P03), got ' + (r.e.code || '') + ' ' + r.e.message);
    if (ms < 2500) return fail(`the rollback gave up after only ${ms} ms (the limit was 3s)`);
    if (!seen.blockers.includes(B.bcbPid)) return fail(`the rollback was waiting for auth.users but was not blocked by the lock holder (blocked by ${JSON.stringify(seen.blockers)}, holder pid ${B.bcbPid})`);
    await B.query('rollback');
    const u = await unchangedSince(st.base, 'after the timed-out rollback');
    return u.ok ? pass(`observed: the rollback waiting for ${seen.mode} on ${seen.rel}, blocked by the lock holder (which held ${bHeld.join(', ')}); it timed out with 55P03 after ${ms} ms (limit 3s); the schema fingerprint and every table are identical to before the attempt`) : fail(u.detail);
  }, { verify: verifyUnchanged });

  // B3: DIAGNOSTIC. Reproduces the first run's overlapping transactions: the provisioning session creates its user INSIDE its transaction (so it holds a lock on auth.users) and then waits for the accounts lock
  // the rollback holds, while the rollback needs a lock on auth.users. By hypothesis (not yet confirmed by PostgreSQL lock evidence) that is a cycle and the deadlock detector cancels one of the two.
  // This scenario does NOT require a particular victim and does NOT treat a deadlock as a successful provisioning: it requires that the rollback does not complete, that whichever operation failed failed with
  // 40P01 (or the rollback with its own documented refusal / timeout), that nothing partial survives, and it records what was observed. The observer is silent once the rollback's wait is seen (it must not look "busy" at the final check).
  await scenario('B3 DIAGNOSTIC: overlapping user creation and rollback (the first run\'s deadlock): the rollback never completes, nothing partial survives, and which operation PostgreSQL cancels is recorded', async () => {
    const B = await newSession(); await B.query('begin'); await B.query(`select 1 from public.payments limit 1`);
    const RB = await startRollback('20s');
    await waitFor('the rollback to hold its locks and wait for payments', async () => (await waiting(RB.c.bcbPid, 'payments')) && (await holds(RB.c.bcbPid, 'accounts', 'ShareRowExclusiveLock')) && (await holds(RB.c.bcbPid, 'customer_refunds', 'AccessExclusiveLock')));
    const S = await newSession(); await S.query('begin'); await newUser(S, U_DL);
    const sHeld = await heldModes(S.bcbPid, 'auth', 'users');
    const sp = settle(S.query('select public.seed_chart_of_accounts($1)', [U_DL]));
    await waitFor('the provisioning call to wait for the accounts lock', () => waiting(S.bcbPid, 'accounts'));
    let finished = false; RB.pend.then(() => { finished = true; });
    await B.query('commit');
    // sample live lock waits only until the rollback is seen waiting on auth.users (or it has finished / 8 s have passed), then stay silent
    const end = Date.now() + 8000; let seen = null;
    while (!seen && !finished && Date.now() < end) {
      const ev = await waitEvidence([RB.c.bcbPid, S.bcbPid]);
      seen = ev.find((e) => e.pid === RB.c.bcbPid && e.rel === 'auth.users') || null;
      if (seen) seen = { rb: seen, s: ev.find((e) => e.pid === S.bcbPid) || null };
      else await sleepMs(20);
    }
    const r = await bounded(RB.pend, 90000, 'the rollback attempt');
    const sr = await bounded(sp, 60000, 'the provisioning call');
    const what = (x, own) => x.ok ? 'completed' : x.e.code === '40P01' ? 'CANCELLED by the deadlock detector (40P01)' : x.e.code === '55P03' ? 'lock timeout (55P03)' : own && /other sessions are in a transaction or running a statement/.test(x.e.message) ? 'refused at its final quiet check' : 'UNEXPECTED ' + (x.e.code || '') + ' ' + x.e.message.split('\n')[0];
    const rbWhat = what(r, true), sWhat = what(sr, false);
    const evidence = seen ? `lock evidence: the rollback was waiting for ${seen.rb.mode} on ${seen.rb.rel}, blocked by pid(s) ${JSON.stringify(seen.rb.blockers)} (the provisioning session is pid ${S.bcbPid}); the provisioning session was ${seen.s ? 'waiting for ' + seen.s.mode + ' on ' + seen.s.rel + ', blocked by ' + JSON.stringify(seen.s.blockers) : 'not waiting any more'}; before the call it held ${sHeld.join(', ') || 'nothing'} on auth.users` : 'lock evidence: the rollback was NOT seen waiting for auth.users (the cycle hypothesis is not confirmed by this run)';
    const summary = `rollback: ${rbWhat}; provisioning call: ${sWhat}; ${evidence}`;
    if (r.ok) return fail('the rollback COMPLETED while a provisioning transaction was open. ' + summary);
    if (/UNEXPECTED/.test(rbWhat) || /UNEXPECTED/.test(sWhat)) return fail('an unexpected failure. ' + summary);
    if (sr.ok) await S.query('commit'); else await S.query('rollback');
    const k = await phase1Intact('after the overlapping transactions');
    if (!k.ok) return fail(summary + '\n' + k.detail);
    const mine = await accountsOf([U_DL]), userRows = (await q('select 1 from auth.users where id = $1', [U_DL])).length;
    const WANT = { accounts_receivable: 'asset', equipment: 'asset', owner_contributions: 'equity', owner_draws: 'equity', opening_balance_equity: 'equity', income: 'income', interest_income: 'income', interest_expense: 'expense', uncategorized_expense: 'expense', sales_refunds: 'income' };
    let survivors = 'no user and no account survived';
    if (sr.ok) {
      // the provisioning call completed: the user must have EXACTLY one account for each of the ten expected system keys, owned by that user, with the right type, and nothing else
      const bad = [];
      if (userRows !== 1) bad.push(`the user row count is ${userRows}, expected 1`);
      for (const [key, type] of Object.entries(WANT)) {
        const hit = mine.filter((m) => m.system_key === key);
        if (hit.length !== 1) bad.push(`${key}: ${hit.length} account(s), expected exactly 1`);
        else { if (hit[0].user_id !== U_DL) bad.push(`${key}: owned by ${hit[0].user_id}, expected the new user`); if (hit[0].type !== type) bad.push(`${key}: type ${hit[0].type}, expected ${type}`); }
      }
      const extra = mine.filter((m) => !(m.system_key in WANT));
      if (extra.length) bad.push('unexpected additional account(s): ' + JSON.stringify(extra.map((m) => m.system_key || m.name)));
      if (bad.length) return fail('the provisioning call completed but its user is not exactly as Phase 1 provisioning defines:\n' + bad.join('\n') + '\n' + summary);
      survivors = `the new user survived with exactly ${Object.keys(WANT).length} accounts, one per expected system key (${Object.keys(WANT).join(', ')}), all owned by that user, every type correct, nothing else`;
    } else if (mine.length || userRows) return fail('the provisioning call failed but left a user or accounts behind (' + userRows + ' user row(s), ' + mine.length + ' account(s)). ' + summary);
    st.base = k.x;
    return pass(`${summary}; afterwards Phase 1 is fully intact (fingerprint identical to S1, every other table, the seeded users' accounts and the history unchanged) and ${survivors}. DIAGNOSTIC OF SAFE FAILURE AND ATOMIC RECOVERY ONLY: this does not show that running a rollback concurrently with live traffic is safe`);
  }, { verify: verifyIntact });

  // ---- C. a call that is blocked elsewhere (not yet at accounts) when the rollback runs ----
  await scenario('C1 A provisioning call blocked ELSEWHERE (on its per-user advisory lock) when the rollback runs: the rollback refuses atomically; the call then completes under Phase 1', async () => {
    const H = await newSession(); await H.query('begin'); await H.query(`select pg_advisory_xact_lock(hashtextextended('coa:' || $1::text, 0))`, [U_ADV]);
    const S = await newSession(); await S.query('begin');                                                                // the user already exists (committed in step 3b)
    const sp = settle(S.query('select public.seed_chart_of_accounts($1)', [U_ADV]));
    await waitFor('the provisioning call to wait for its advisory lock', () => waitingAdvisory(S.bcbPid));
    const RB = await startRollback('60s');
    const r = await bounded(RB.pend, 90000, 'the rollback attempt');
    if (r.ok) return fail('the rollback completed while a provisioning call was blocked inside the Phase 1 function; it would have resumed after the commit and created a sales_refunds account');
    if (!/other sessions are in a transaction or running a statement/.test(r.e.message)) return fail('refused, but with an unexpected message: ' + r.e.message);
    const mid = await unchangedSince(st.base, 'while the call is still blocked'); if (!mid.ok) return fail(mid.detail);
    await H.query('commit');
    const sr = await bounded(sp, 60000, 'the provisioning call'); if (!sr.ok) return fail('the provisioning call failed: ' + sr.e.message);
    await S.query('commit');
    const x = await everything();
    const a = checkSameFingerprint(st.S1, x.fp, 'first application', 'after the refused rollback'); if (!a.ok) return fail(a.detail);
    const mine = await accountsOf([U_ADV]);
    if (mine.filter((m) => m.system_key === 'sales_refunds').length !== 1) return fail('the call did not provision normally under Phase 1');
    st.base = x;
    return pass('refused before commit (nothing changed while the call was blocked); after the refusal the blocked call completed under the still-applied Phase 1 (one sales_refunds account), fingerprint identical to S1');
  }, { verify: verifyIntact });

  // ---- D. evidence for the underlying question: does a blocked call keep running its OLD function body after another session replaces and commits it? ----
  await scenario('D1 Probe: a call blocked inside a PL/pgSQL function keeps running the OLD body after the function is replaced and committed by another session', async () => {
    const mk = (tag) => `create or replace function public._bcb_probe_stale() returns text language plpgsql as $f$ begin perform pg_advisory_xact_lock(7770001); return '${tag}'; end $f$`;
    await q(mk('old'));
    try {
      const H = await newSession(); await H.query('begin'); await H.query('select pg_advisory_xact_lock(7770001)');
      const S = await newSession(); await S.query('begin');
      const sp = settle(S.query('select public._bcb_probe_stale() as v'));
      await waitFor('the probe call to wait', () => waitingAdvisory(S.bcbPid));
      await q(mk('new'));                                                                // committed by the observer (autocommit) while the call is blocked
      await H.query('commit');
      const sr = await bounded(sp, 30000, 'the probe call'); if (!sr.ok) return fail('probe failed: ' + sr.e.message);
      const got = sr.v.rows[0].v; await S.query('rollback');
      const fresh = (await q('select public._bcb_probe_stale() as v'))[0].v;
      if (got !== 'old' || fresh !== 'new') return fail(`unexpected: the blocked call returned "${got}" and a fresh call returned "${fresh}" (expected "old" and "new"); the reasoning in the plan must be revisited`);
      return pass('the blocked call returned "old" (its original body) although "new" was already committed; a fresh call returned "new". So a session already inside the Phase 1 seeding function keeps running the Phase 1 body after a rollback commits, which is why the rollback refuses while any other session is busy');
    } finally { await q('drop function if exists public._bcb_probe_stale()').catch(() => {}); }
  });
  await gstep('D2 The probe left nothing behind (fingerprint identical to S1)', async () => verdict(checkSameFingerprint(st.S1, await fingerprintMap(obs), 'first application', 'after the probe')));

  // ---- E. provisioning already in progress when the rollback begins: the rollback waits for it, then completes safely ----
  await scenario('E1 Provisioning already in progress when the rollback begins: the rollback waits, sees the committed account, removes it, and completes', async () => {
    // the exact auth.users rows immediately before this scenario creates its user (E4 compares them row by row)
    st.usersBefore = await q('select id::text as id, x::text as t from auth.users x order by id');
    const P = await newSession(); await P.query('begin'); await newUser(P, U_PROV); await P.query('select public.seed_chart_of_accounts($1)', [U_PROV]);
    const RB = await startRollback('60s');
    await waitFor('the rollback to wait for the open account writer', async () => (await waiting(RB.c.bcbPid, 'accounts')) && (await holds(RB.c.bcbPid, 'customer_refunds', 'AccessExclusiveLock')));
    await P.query('commit');                                                       // from here on the observer stays silent until the rollback has finished
    const r = await bounded(RB.pend, 90000, 'the rollback');
    if (!r.ok) return fail('the rollback failed: ' + (r.e.code || '') + ' ' + r.e.message);
    st.rolled = true; return pass(`the rollback waited for the open provisioning transaction, then completed (${r.v.ms} ms in total)`);
  });
  await gstep('E2 After that rollback: exactly the enumerated retained differences from production', async () => verdict(checkExactDifferences(await fingerprintMap(obs), RETAINED)));
  await gstep('E3 No sales_refunds account remains for ANY user (the three provisioned during the scenarios and both seeded users); every other account is intact', async () => {
    const left = await q(`select user_id, name from public.accounts where system_key = 'sales_refunds'`);
    if (left.length) return fail('sales_refunds accounts remain: ' + JSON.stringify(left));
    const seeded = await accountsOf(SEEDED), want = st.accBefore.filter((a) => a.system_key !== 'sales_refunds');
    if (!same(seeded, want)) return fail('the seeded users\' other accounts changed:\n' + JSON.stringify(want) + '\n' + JSON.stringify(seeded));
    const per = {};
    for (const u of EXTRA) per[u.slice(-2)] = (await accountsOf([u])).filter((a) => a.system_key).length;
    if (Object.values(per).some((n) => n !== 9)) return fail('an extra user does not have exactly its nine original system accounts: ' + JSON.stringify(per));
    return pass('no sales_refunds account anywhere; the two seeded users\' other accounts (including the user-created same-name account) are unchanged; each of the three extra users has exactly its nine original system accounts');
  });
  await gstep('E4 No other table changed and no history row was lost, changed or duplicated; auth.users has exactly the intended new user (d1) and every earlier user row is unchanged', async () => {
    const x = await everything(); const bad = []; let tables = 0;
    // every table except accounts (E3 checks it exactly) and auth.users (compared row by row just below) keeps its exact row count and content checksum
    for (const [t, v] of Object.entries(st.base.data)) {
      if (t === 'public.accounts' || t === 'auth.users') continue;
      tables++;
      if (!(t in x.data)) { if (t === 'public.customer_refunds' && v === '0:empty') continue; bad.push(t + ' missing after'); } else if (x.data[t] !== v) bad.push(`${t}: ${v} before, ${x.data[t]} after`);
    }
    // auth.users: every row that existed immediately before E1 is byte-for-byte unchanged, and exactly ONE row was added, whose COMPLETE record (all 35 columns) is the one the E1 insertion
    // must produce. The expected record is written out here from the local table definition (tools/local-db/sql/02_auth_shim_generated.sql, generated from the production catalog) and from the
    // insertion's intention (`insert into auth.users (id, email, aud, role) values (d1, 'rbc-00d1@example.invalid', 'authenticated', 'authenticated')`); it is not derived from the helper that made it.
    // The insertion names four columns; every other column therefore takes its declared default: NULL where the definition has none (and where the default is NULL::character varying), '' for the four
    // phone/email-change token defaults, 0 for email_change_confirm_status, false for is_sso_user and is_anonymous, and confirmed_at is GENERATED ALWAYS AS least(email_confirmed_at, phone_confirmed_at),
    // which is NULL because both inputs are NULL. There is no trigger on the table and created_at/updated_at have no default, so NO column holds a dynamically generated value; a non-NULL
    // created_at or updated_at (or any other difference) would mean a default or trigger exists that this test does not know about, and is reported as a failure, not ignored.
    const D1_RECORD = {
      instance_id: null, id: '00000000-0000-4000-8000-0000000000d1', aud: 'authenticated', role: 'authenticated', email: 'rbc-00d1@example.invalid', encrypted_password: null,
      email_confirmed_at: null, invited_at: null, confirmation_token: null, confirmation_sent_at: null, recovery_token: null, recovery_sent_at: null,
      email_change_token_new: null, email_change: null, email_change_sent_at: null, last_sign_in_at: null, raw_app_meta_data: null, raw_user_meta_data: null, is_super_admin: null,
      created_at: null, updated_at: null, phone: null, phone_confirmed_at: null, phone_change: '', phone_change_token: '', phone_change_sent_at: null,
      confirmed_at: null, email_change_token_current: '', email_change_confirm_status: 0, banned_until: null, reauthentication_token: '', reauthentication_sent_at: null,
      is_sso_user: false, deleted_at: null, is_anonymous: false };
    const nowRows = await q('select id::text as id, x::text as t from auth.users x order by id');
    const was = new Map(st.usersBefore.map((r) => [r.id, r.t])), is = new Map(nowRows.map((r) => [r.id, r.t]));
    for (const [id, t] of was) { if (!is.has(id)) bad.push(`auth.users: the earlier user ${id} is missing`); else if (is.get(id) !== t) bad.push(`auth.users: the earlier user ${id} changed:\n  before ${t}\n  after  ${is.get(id)}`); }
    const added = nowRows.filter((r) => !was.has(r.id));
    if (added.length !== 1) bad.push(`auth.users: expected exactly one new user, found ${added.length}: ${JSON.stringify(added.map((a) => a.id))}`);
    else if (added[0].id !== D1_RECORD.id) bad.push(`auth.users: the one new user is ${added[0].id}, expected ${D1_RECORD.id}`);
    else {
      const got = (await q('select to_jsonb(x) as j from auth.users x where x.id = $1', [D1_RECORD.id]))[0].j;
      const wantKeys = Object.keys(D1_RECORD), gotKeys = Object.keys(got);
      for (const k of wantKeys) if (!(k in got)) bad.push(`auth.users: the new user's record has no column ${k}`); else if (JSON.stringify(got[k]) !== JSON.stringify(D1_RECORD[k])) bad.push(`auth.users: the new user's column ${k} is ${JSON.stringify(got[k])}, expected ${JSON.stringify(D1_RECORD[k])}`);
      for (const k of gotKeys) if (!(k in D1_RECORD)) bad.push(`auth.users: the table has a column ${k} that this test does not know (value ${JSON.stringify(got[k])}); the expected record must be reviewed`);
    }
    // the history rows, row by row: ALWAYS evaluated, even when something above already failed
    const histNow = await historyRows(); const histSame = same(histNow, st.histBefore);
    if (!histSame) bad.push(`history rows changed: ${st.histBefore.length} before, ${histNow.length} after (compared row by row)`);
    if (bad.length) return fail(bad.join('\n') + `\n(history rows compared row by row: ${histSame ? 'identical' : 'DIFFERENT'}; ${tables} other tables compared by checksum)`);
    return pass(`${tables} tables identical by row count and checksum (accounts is checked exactly in E3, auth.users row by row below); ${st.histBefore.length} history rows identical row by row; auth.users: all ${was.size} earlier user rows unchanged and exactly one new user, d1, whose complete 35-column record equals the expected record (no dynamically generated values)`);
  });
  await gsuite('E5 History is still protected (including TRUNCATE)', HIST_PROTECT);
  await gsuite('E6 System accounts are still protected and accounts_guard() is the baseline guard', ACCT_GUARD);
  await gstep('F1 Re-apply Phase 1 and compare with the first application (S1)', async () => { const a = await runScript(pw, MIGRATION); if (a.status !== 'PASS') return a; return verdict(checkSameFingerprint(st.S1, await fingerprintMap(obs), 'first application', 'after re-application')); });
  await gsuite('F2 History is still protected after the re-application', HIST_PROTECT);
  await gsuite('F3 System accounts are still protected after the re-application', ACCT_GUARD);
  await gstep('G1 Remove all synthetic users', async () => { const a = await removeUsers(ALL_SYNTHETIC); await kit.closeSession(obs); obs = null; return a; });
  await gsuite('G2 All tables empty at the end (Phase 1 stays applied)', RESIDUAL);
  rep.notRun('Documented limit', 'a session that starts between the rollback\'s final quiet-check and its commit (microseconds) is not covered and cannot be tested deterministically; see the rollback plan, section 13, for the proposed forward-migration guard');
  await finalCheck(obs); obs = null;
}


// ---- harness self-check: proves an unexpected connection termination and an uncaught error are REPORTED as failures with a non-zero exit status ----
// The parent runs two child processes that fail ON PURPOSE (their summaries show FAIL by design) and checks how they failed. Nothing in the database changes.
if (stage === 'rollback-concurrency-selfcheck') {
  const pass = (detail) => ({ status: 'PASS', detail });
  const fail = (detail) => ({ status: 'FAIL', detail });
  const runChild = (mode) => new Promise((resolve) => {
    const env = { ...process.env, PGPASSWORD: pw, BCB_SELFCHECK_CHILD: '1', BCB_SELFCHECK_MODE: mode };      // the password goes to the child through its environment, in memory only
    const startedAt = Date.now();
    const p = spawn(process.execPath, [path.join(TOOLS_DIR, 'run-tests.mjs'), '--stage', 'rollback-concurrency-selfcheck-child'], { env, cwd: ROOT });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { out += '\n(parent: the child did not finish within 120 s and was stopped)'; p.kill(); }, 120000);
    p.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, startedAt }); });
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: out + String(e), startedAt }); });
  });
  const usedDirs = new Set();
  const checkChild = async (mode, needles, forbidden = []) => {
    const r = await runChild(mode); const problems = [];
    if (r.code !== 1) problems.push(`the child exited with status ${r.code}; a failed run must exit with 1`);
    const m = /Logs folder: (.+)/.exec(r.out);
    if (!m) { problems.push('the child printed no "Logs folder" line, so no failure report was written'); return { problems, out: r.out }; }
    const dir = m[1].trim();
    // each child must have its OWN, NEW results folder; nothing in it may predate this child run
    if (usedDirs.has(dir)) problems.push(`the child reported a folder that another child already used (${dir}); evidence would be mixed`);
    usedDirs.add(dir);
    let summary = '', latest = '', logs = '';
    try {
      for (const f of fs.readdirSync(dir)) { const age = fs.statSync(path.join(dir, f)).mtimeMs; if (age < r.startedAt - 2000) problems.push(`${f} in the child folder is older than this child run (previous evidence)`); }
      logs = fs.readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    } catch { problems.push('the child folder could not be read'); }
    try { summary = fs.readFileSync(path.join(dir, 'SUMMARY.txt'), 'utf8'); } catch { problems.push('no SUMMARY.txt in the child folder'); }
    if (summary && !summary.includes(`Logs folder: ${dir}`)) problems.push('the child SUMMARY.txt does not name its own folder');
    if (!logs.includes(`mode: ${mode}.`)) problems.push(`the child folder does not carry the mode "${mode}" notice, so it is not this child's own evidence`);
    try { latest = fs.readFileSync(path.join(RESULTS_DIR, 'LATEST-SUMMARY.txt'), 'utf8'); } catch { problems.push('no LATEST-SUMMARY.txt'); }
    if (!/OVERALL: FAIL/.test(summary)) problems.push('the child summary does not say OVERALL: FAIL');
    if (summary && latest !== summary) problems.push('LATEST-SUMMARY.txt is not the child\'s summary, so an older result could be mistaken for the latest');
    for (const n of needles) if (!logs.includes(n) && !summary.includes(n)) problems.push(`the failure report does not contain "${n}"`);
    for (const f of forbidden) if (f.test(logs + summary)) problems.push(`the failure report wrongly contains ${f} (an expected, harness-made termination was reported as unexpected)`);
    return { problems, out: r.out, dir };
  };
  const snap = {};
  const dbState = () => withDb(async (c) => ({ fp: await fingerprintMap(c), data: await dataDigest(c) }));
  // The checks below are independent: each one runs and records its own result even if another failed (unlike step(), which stops after the first failure).
  const always = async (name, fn) => {
    let r; try { r = await fn(); } catch (e) { r = fail('the check itself could not complete: ' + (e && e.message ? e.message : e)); }
    rep.add(name, r.status, r.detail || '');
  };
  await step('SC0 The local database identity and environment marker are verified, and its schema fingerprint and a checksum of every table are captured', async () => {
    snap.before = await dbState();      // withDb runs assertTestDatabase first: local host, PostgreSQL 17, no Supabase roles, database name, environment marker
    return pass(`identity and marker verified; ${snap.before.fp.size} fingerprint entries and ${Object.keys(snap.before.data).length} tables captured`);
  });
  if (snap.before) {
    await always('SC1 A session ended by someone else during a scenario is reported as a FAILURE (non-zero exit, failure summary, no stale latest result), and the cleanup still verifies', async () => {
      const r = await checkChild('termination', ['unexpected connection error', 'victim', 'Z Final verification', 'NOTICE: this is a harness SELF-CHECK child run'], [/killer pid \d+/]);
      return r.problems.length ? fail(r.problems.join('\n') + '\n--- child output ---\n' + r.out.slice(-1500)) : pass(`the child run failed as designed (exit 1); report in ${r.dir}`);
    });
    await always('SC2 An uncaught error while a session is busy is recorded as a FAILURE with the original error preserved, the busy session is terminated by the cleanup and NOT reported as an unexpected termination (0 unexpected connection errors), and the exit is non-zero', async () => {
      const r = await checkChild('rejection', ['SELFCHECK simulated unhandled rejection', 'Emergency cleanup of test sessions', 'terminated: 1', 'unexpected connection errors observed: 0', 'NOTICE: this is a harness SELF-CHECK child run']);
      return r.problems.length ? fail(r.problems.join('\n') + '\n--- child output ---\n' + r.out.slice(-1500)) : pass(`the child run failed as designed (exit 1); report in ${r.dir}`);
    });
    await always('SC3 The database is exactly as it was: schema fingerprint and every table identical (the self-check changed nothing)', async () => {
      try {
        const after = await dbState(); const a = checkSameFingerprint(snap.before.fp, after.fp, 'before', 'after'), b = checkSameDigest(snap.before.data, after.data, 'before', 'after');
        return a.ok && b.ok ? pass(a.detail + '\n' + b.detail) : fail('DATABASE CHANGED during the self-check:\n' + a.detail + '\n' + b.detail);
      } catch (e) { return fail('DATABASE PRESERVATION IS UNVERIFIED: the after-state could not be read (' + (e && e.message ? e.message : e) + ')'); }
    });
  } else {
    rep.notRun('SC1-SC3 (not run)', 'DATABASE PRESERVATION IS UNVERIFIED: SC0 did not establish the database identity, so no session was opened and no child run was started');
  }
  await finalCheck(null);
  const bad = rep.items.filter((i) => i.status === 'FAIL').length;
  rep.add(`SELF-CHECK VERDICT: ${bad ? 'FAIL' : 'PASS'}`, bad ? 'FAIL' : 'PASS', bad
    ? 'At least one self-check item above failed: the harness did NOT handle a failure correctly, or database preservation could not be verified. (A FAIL inside a child folder is expected; a FAIL here is not.)'
    : 'The harness reported both deliberate failures correctly and the database is unchanged. The two child runs ended in FAIL ON PURPOSE (folders named ...selfcheck-child); those FAIL summaries are expected and are not acceptance-test failures. The acceptance stage (8-Run-Rollback-Concurrency-Test.bat) was NOT run.');
}

if (stage === 'rollback-concurrency-selfcheck-child') {
  const mode = process.env.BCB_SELFCHECK_MODE;
  rep.add('NOTICE: this is a harness SELF-CHECK child run. It is SUPPOSED to fail; its FAIL result is expected and is NOT an acceptance-test failure', 'PASS', `mode: ${mode}. It was started by the self-check parent run, which judges it.`);
  const scenario = makeScenario({ kit, step, rep, apps: [TEST_APP] });
  if (mode === 'termination') {
    await scenario('S0 (self-check) a tracked session is ended by someone else in the middle of a scenario', async () => {
      const victim = await kit.open('victim', TEST_APP); const killer = await kit.open('killer', TEST_APP);
      const hit = await killer.query(`select pg_terminate_backend(a.pid) as ok from pg_stat_activity a where a.pid = $1 and a.datname = current_database() and a.usename = current_user and a.application_name = $2
                                          and a.backend_type = 'client backend' and extract(epoch from a.backend_start)::text = $3 and a.pid <> pg_backend_pid()`, [victim.bcbPid, TEST_APP, victim.bcbEntry.bs]);   // identity re-checked in the same statement; deliberately NOT announced to the harness
      if (hit.rowCount !== 1) throw new Error('self-check setup: the identity check did not match exactly one session');
      for (let i = 0; i < 100 && kit.peekUnexpected().length === 0; i++) await sleepMs(100);
      return { status: 'PASS', detail: 'the scenario body finished and did not notice anything (the harness itself must report the failure)' };
    });
  } else if (mode === 'rejection') {
    const busy = await kit.open('busy session', TEST_APP);
    busy.query('select pg_sleep(60)').catch(() => {});                                                     // a session that is busy when the failure happens
    await sleepMs(500);
    Promise.reject(new Error('SELFCHECK simulated unhandled rejection'));
    await sleepMs(30000);                                                                                   // the emergency handler ends the process long before this
    rep.add('self-check child: the emergency handler did not stop this run', 'FAIL', 'the simulated unhandled rejection was not handled');
  } else rep.add('self-check child: unknown mode', 'FAIL', String(mode));
  await finalCheck(null);
}

const ok = rep.finish();
process.exit(ok ? 0 : 1);
