// Test-session bookkeeping for the multi-session stages. LOCAL TEST DATABASE ONLY (every connection goes through common.connect, which is hard-wired to 127.0.0.1).
//  * every connection gets an 'error' listener (installed by common.connect): an error that was not announced is recorded as an UNEXPECTED failure, never swallowed;
//  * sessions are tracked with an identity (pid + backend start time + application name + role + database); only tracked sessions are ever ended;
//  * idle sessions are closed normally; a session is terminated only if it is still busy, and only by a statement that re-checks its identity (guards against pid reuse);
//  * every cleanup is time-bounded and VERIFIED (no tracked or stray test session remains);
//  * an emergency handler (non-reentrant, bounded) turns any uncaught error into a recorded FAIL, cleans up, and exits non-zero.
import fs from 'node:fs';
import path from 'node:path';
import { connect, assertTestDatabase, setConnectionErrorHandler, OWNER, DB, RESULTS_DIR } from './common.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bounded = (promise, ms, what) => { let t; return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} did not finish within ${ms / 1000}s`)), ms); })]).finally(() => clearTimeout(t)); };
const short = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 300);

export function createSessionKit({ password }) {
  const registry = new Map();        // pid -> entry
  const unexpected = [];             // connection errors nobody announced
  const handler = (c, e) => {
    const entry = c.bcbEntry;
    if (entry && entry.expectedEnd) { entry.expectedErrors = (entry.expectedErrors || 0) + 1; return; }   // announced: this harness is ending that connection on purpose
    unexpected.push({ label: c.bcbLabel || 'untracked connection', pid: c.bcbPid ?? 'unknown', code: (e && e.code) || '', message: short(e) });
  };
  setConnectionErrorHandler(handler);

  async function open(label, app, { persistent = false } = {}) {
    const c = await connect({ user: OWNER, password, database: DB });
    c.bcbLabel = label;
    try {
      await assertTestDatabase(c);
      await c.query(`set application_name = '${app}'`); await c.query(`set statement_timeout = '120s'`);
      const r = (await c.query(`select pg_backend_pid() as pid, extract(epoch from backend_start)::text as bs from pg_stat_activity where pid = pg_backend_pid()`)).rows[0];
      const entry = { c, label, app, pid: r.pid, bs: r.bs, persistent, expectedEnd: false, closedByUs: false };
      c.bcbPid = r.pid; c.bcbEntry = entry; registry.set(r.pid, entry);
      return c;
    } catch (e) { c.bcbEntry = { expectedEnd: true }; await Promise.race([c.end().catch(() => {}), sleep(3000)]); throw e; }
  }
  async function closeSession(c) {          // the normal way to end a session this harness is finished with
    const entry = c.bcbEntry; if (entry) { entry.expectedEnd = true; entry.closedByUs = true; registry.delete(entry.pid); }
    await Promise.race([c.end().catch(() => {}), sleep(3000)]);
  }
  async function adminSession() {
    const a = await connect({ user: OWNER, password, database: DB });
    a.bcbLabel = 'cleanup-admin'; a.bcbEntry = { expectedEnd: false };
    try { await assertTestDatabase(a); } catch (e) { a.bcbEntry.expectedEnd = true; await a.end().catch(() => {}); throw e; }
    return a;
  }
  const closeAdmin = async (a) => { a.bcbEntry.expectedEnd = true; await Promise.race([a.end().catch(() => {}), sleep(3000)]); };

  // the tracked sessions that are still on the server, matched on pid AND backend start AND application name AND role AND database
  const rowsFor = async (adm, entries) => entries.length === 0 ? [] : (await adm.query(
    `select a.pid, a.state from pg_stat_activity a join unnest($1::int[], $2::text[], $3::text[]) as t(pid, bs, app) on t.pid = a.pid and t.bs = extract(epoch from a.backend_start)::text and t.app = a.application_name
      where a.datname = current_database() and a.usename = current_user and a.backend_type = 'client backend' and a.pid <> pg_backend_pid()`,
    [entries.map((e) => e.pid), entries.map((e) => e.bs), entries.map((e) => e.app)])).rows;
  // one statement: re-checks the identity and terminates in the same breath, so a reused pid can never be hit
  const terminateOne = async (adm, e) => (await adm.query(
    `select pg_terminate_backend(a.pid) as ok from pg_stat_activity a where a.pid = $1 and a.datname = current_database() and a.usename = current_user and a.application_name = $2
        and a.backend_type = 'client backend' and extract(epoch from a.backend_start)::text = $3 and a.pid <> pg_backend_pid()`, [e.pid, e.app, e.bs])).rows;
  const strays = async (adm, apps) => (await adm.query(
    `select pid, application_name, state from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid() and application_name = any($1::text[])`, [apps])).rows;

  // End the tracked (non-persistent, unless final) sessions and verify none is left. Never touches an untracked session.
  async function doCleanup({ final, apps }) {
    const entries = [...registry.values()].filter((e) => final || !e.persistent);
    const problems = []; let ended = 0, terminated = 0;
    const adm = await adminSession();
    try {
      const before = new Map((await rowsFor(adm, entries)).map((r) => [r.pid, r.state]));
      for (const e of entries) {
        const state = before.get(e.pid);
        if (state === undefined) {            // gone before we touched it: not ours to end, and nobody announced it
          if (!e.closedByUs) unexpected.push({ label: e.label, pid: e.pid, code: '', message: 'the session had disappeared from the server before cleanup' });
          registry.delete(e.pid); continue;
        }
        e.expectedEnd = true; e.closedByUs = true;     // from here on, ending this connection is deliberate
        let kill = state !== 'idle';
        if (/^idle in transaction/.test(state)) { try { await bounded(e.c.query('rollback'), 3000, 'rollback of an open transaction'); kill = false; } catch { kill = true; } }
        if (kill) {
          const t = await terminateOne(adm, e);
          if (t.length === 1 && t[0].ok === true) terminated += 1; else problems.push(`${e.label} (pid ${e.pid}): not terminated (identity check matched ${t.length} session(s))`);
        }
        await Promise.race([e.c.end().catch(() => {}), sleep(3000)]); ended += 1;
      }
      // verify: wait briefly for the server to drop them, then require none of the tracked and none of the tagged strays
      for (let i = 0; i < 50; i++) { if ((await rowsFor(adm, entries)).length === 0) break; await sleep(100); }
      const left = await rowsFor(adm, entries);
      for (const r of left) problems.push(`tracked session pid ${r.pid} is still on the server (${r.state})`);
      for (const e of entries) registry.delete(e.pid);
      const mine = new Set(entries.map((e) => e.pid)); const keep = new Set([...registry.keys()]);
      const stray = (await strays(adm, apps)).filter((r) => !mine.has(r.pid) && !keep.has(r.pid));
      for (const r of stray) problems.push(`untracked test session pid ${r.pid} (${r.application_name}, ${r.state}) is on the server; it was NOT touched`);
      return { ok: problems.length === 0, problems, ended, terminated };
    } finally { await closeAdmin(adm); }
  }
  const cleanup = ({ final = false, apps = [], limitMs = 30000 } = {}) =>
    bounded(doCleanup({ final, apps }), limitMs, 'session cleanup').catch((e) => ({ ok: false, problems: ['cleanup did not complete: ' + short(e)], ended: 0, terminated: 0 }));

  return { open, closeSession, cleanup, registry, peekUnexpected: () => unexpected.slice(), drainUnexpected: () => unexpected.splice(0, unexpected.length) };
}

// A scenario: its OWN result is recorded first (file and console), then the sessions are cleaned up; PASS requires the scenario to have passed AND the cleanup to have succeeded
// AND no unexpected connection error to have occurred. Anything else is a FAIL that shows all of it.
export function makeScenario({ kit, step, rep, apps }) {
  const recordFile = () => path.join(rep.dir, 'SCENARIO-RESULTS-BEFORE-CLEANUP.txt');
  const withLimit = (p, ms, what) => new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error(what + ' did not finish within ' + ms / 1000 + ' s')), ms); p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); }); });
  // opts.verify (optional): an async function returning { ok, detail }. It is the scenario's own "nothing was changed / everything is intact" comparison.
  // When the scenario does NOT pass (a failed check OR an unexpected throw), it still runs, AFTER the cleanup has released every lock the scenario held (bounded to 30 s),
  // so a failure can never leave the database state unverified when the database can be read. If it cannot run, that is reported as UNVERIFIED.
  return (name, fn, opts = {}) => step(name, async () => {
    let res; let thrown = null;
    try { res = await fn(); } catch (e) { thrown = e; }
    const before = thrown ? { status: 'FAIL', detail: 'the scenario threw: ' + (thrown.stack || thrown.message || thrown) } : res;
    try { fs.appendFileSync(recordFile(), `[${before.status}] ${name}\n${String(before.detail || '')}\n\n`); console.log(`      | before cleanup: ${before.status}`); } catch { /* the step result below is the record of last resort */ }
    const cl = await kit.cleanup({ apps });
    const unexpected = kit.drainUnexpected();
    const problems = [];
    if (!cl.ok) problems.push('cleanup FAILED: ' + cl.problems.join('; '));
    if (unexpected.length) problems.push('unexpected connection error(s) (a session was ended by something other than this harness): ' + unexpected.map((u) => `${u.label} pid ${u.pid} ${u.code} ${u.message}`).join(' | '));
    let verification = null;
    if (before.status !== 'PASS' && typeof opts.verify === 'function') {
      try {
        const v = await withLimit(opts.verify(), 30000, 'the post-failure verification');
        verification = `post-failure verification (run after cleanup, because the scenario did not pass): ${v.ok ? 'PASS (the comparison holds)' : 'FAIL'}\n${v.detail}`;
      } catch (e) { verification = `post-failure verification COULD NOT RUN (${e.message || e}): THE DATABASE STATE AFTER THIS FAILURE IS UNVERIFIED`; }
      try { fs.appendFileSync(recordFile(), verification + '\n\n'); } catch { /* the step result below carries it */ }
    }
    if (before.status === 'PASS' && problems.length === 0) return { status: 'PASS', detail: `${before.detail} | cleanup OK: ${cl.ended} session(s) closed normally or ended, ${cl.terminated} terminated` };
    return { status: 'FAIL', detail: [`scenario result BEFORE cleanup: ${before.status} - ${before.detail}`, ...problems, ...(verification ? [verification] : [])].join('\n') };
  });
}

// ---- failure reporting that cannot leave an older success looking like the latest result ----
const writeBoth = (rep, text) => { fs.writeFileSync(path.join(rep.dir, 'SUMMARY.txt'), text); fs.writeFileSync(path.join(RESULTS_DIR, 'LATEST-SUMMARY.txt'), text); };
export function writeInProgress(rep, stage) {
  writeBoth(rep, [`BCB local test run: ${stage}`, `Started: ${new Date().toString()}`, '',
    'STATUS: INCOMPLETE. This run has not finished (or was killed). It is NOT a pass.', 'Any earlier result in another folder is not the latest result.', '', `Logs folder: ${rep.dir}`].join('\n'));
}

export function installEmergency({ rep, kit, apps = [], hardLimitMs = 45000 }) {
  let running = false;
  const fallback = (what, original, cleanupNote) => {
    try { writeBoth(rep, [`BCB local test run: ${rep.stage}`, `Finished: ${new Date().toString()}`, '', 'OVERALL: FAIL (emergency fallback summary)', what, '', 'Original error:', original, '', cleanupNote || '', `Logs folder: ${rep.dir}`].join('\n')); } catch { /* nothing more can be done */ }
  };
  const emergency = (kind, err) => {
    if (running) { try { console.error(`(a further failure while handling the first one was ignored: ${short(err)})`); } catch { /* ignore */ } return; }   // non-reentrant
    running = true;
    const original = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error(`\nUNEXPECTED ${kind}: ${original.split('\n')[0]}\nRecording the failure and cleaning up (limit ${hardLimitMs / 1000}s)...`);
    const hard = setTimeout(() => { fallback(`The emergency handler did not finish within ${hardLimitMs / 1000}s (${kind}).`, original, 'Cleanup may be incomplete: check for leftover sessions.'); process.exit(1); }, hardLimitMs);
    (async () => {
      try { rep.add(`UNEXPECTED ERROR (${kind})`, 'FAIL', original); } catch (e) { fallback(`Could not record the failure normally (${short(e)}).`, original); }
      let r = null; let cleanupErr = null;
      try { r = await kit.cleanup({ final: true, apps, limitMs: 25000 }); } catch (e) { cleanupErr = short(e); }
      const problems = cleanupErr ? [cleanupErr] : (r && !r.ok ? r.problems : []);
      // Connection errors nobody announced are reported here too: terminations this cleanup performed itself are announced beforehand, so the count must be 0 unless something else ended a session.
      const unex = kit.drainUnexpected();
      const unexLines = unex.map((u) => `  unexpected: ${u.label} pid ${u.pid} ${u.code} ${u.message}`);
      const detail = `sessions ended: ${r ? r.ended : 0}, terminated: ${r ? r.terminated : 0}; unexpected connection errors observed: ${unex.length}` + (unexLines.length ? '\n' + unexLines.join('\n') : '') + (problems.length ? '\nproblems:\n' + problems.join('\n') : '');
      try { rep.add('Emergency cleanup of test sessions', problems.length || unex.length ? 'FAIL' : 'PASS', detail); } catch { /* ignore */ }
      try { rep.finish(); } catch (e) { fallback(`Could not write the normal summary (${short(e)}).`, original); }
    })().finally(() => { clearTimeout(hard); process.exit(1); });
  };
  process.on('uncaughtException', (e) => emergency('uncaught exception', e));
  process.on('unhandledRejection', (e) => emergency('unhandled promise rejection', e));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => emergency(`interruption (${sig})`, new Error(`the run was interrupted by ${sig}`)));
}
