// Shared helpers for the local test-database tools. NOTHING here ever connects to a host other than this computer.
// Passwords are typed at a hidden prompt, held in memory only, and never written to files, logs or the command line.
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const TOOLS_DIR = path.resolve(here, '..');
export const ROOT = path.resolve(TOOLS_DIR, '..', '..');
export const BASELINE_DIR = path.join(ROOT, 'db', 'baseline', 'reconstructed_2026-12-13');
export const RESULTS_DIR = path.join(ROOT, 'local-test-results');

export const HOST = '127.0.0.1';                       // hard-coded: this computer only
export const PORT = Number(process.env.BCB_LOCAL_PG_PORT || 5432);
export const DB = 'bcb_local_test';
export const OWNER = 'bcb_test_owner';
export const MARKER_VALUE = 'bcb-local-test-v1';
export const APP_ROLES = ['anon', 'authenticated', 'service_role'];

export function readSql(file) { return fs.readFileSync(file, 'utf8'); }

// ---------------------------------------------------------------- hidden password prompt
export function askHidden(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin, stdout = process.stdout;
    stdout.write(prompt);
    let buf = '';
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume(); stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          if (stdin.isTTY) stdin.setRawMode(false);
          stdin.pause(); stdin.removeListener('data', onData); stdout.write('\n');
          return resolve(buf);
        } else if (c === '\u0003') { process.exit(130); }
        else if (c === '\u007f' || c === '\b') { buf = buf.slice(0, -1); }
        else { buf += c; }
      }
    };
    stdin.on('data', onData);
  });
}

export function askLine(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    let buf = '';
    stdin.resume(); stdin.setEncoding('utf8');
    const onData = (chunk) => {
      buf += chunk;
      if (buf.includes('\n')) { stdin.pause(); stdin.removeListener('data', onData); resolve(buf.split(/\r?\n/)[0].trim()); }
    };
    stdin.on('data', onData);
  });
}

// ---------------------------------------------------------------- connections (always 127.0.0.1)
// A pg Client with no 'error' listener crashes Node when the server ends an idle connection. Stages that need to survive and REPORT such events install a handler here;
// every connection created afterwards gets its listener before it connects. Stages that do not install one behave exactly as before.
let connectionErrorHandler = null;
export function setConnectionErrorHandler(fn) { connectionErrorHandler = fn; }
export async function connect({ user, password, database }) {
  const c = new pg.Client({ host: HOST, port: PORT, user, password, database, connectionTimeoutMillis: 8000, application_name: 'bcb-local-test' });
  if (connectionErrorHandler) c.on('error', (e) => connectionErrorHandler(c, e));
  await c.connect();
  return c;
}

// ---------------------------------------------------------------- safety checks
// 1) the server must be on this computer, 2) PostgreSQL 17, 3) must not look like a real Supabase server.
export async function assertLocalServer(c) {
  const r = (await c.query(`select inet_server_addr()::text as addr, current_setting('server_version_num')::int as ver`)).rows[0];
  const addr = r.addr;
  if (!(addr === null || addr === '127.0.0.1' || addr === '::1' || addr.startsWith('127.'))) throw new Error(`REFUSING: the server address is ${addr}, not this computer.`);
  if (r.ver < 170000 || r.ver >= 180000) throw new Error(`REFUSING: expected PostgreSQL 17, found server_version_num ${r.ver}.`);
  const sb = (await c.query(`select rolname from pg_roles where rolname in ('supabase_admin','supabase_auth_admin','authenticator','supabase_read_only_user')`)).rows;
  if (sb.length) throw new Error(`REFUSING: this server has Supabase platform roles (${sb.map((x) => x.rolname).join(', ')}); it looks like a real Supabase database.`);
  return r;
}

// For any destructive or test action on the test database: right host, right database name, and the environment marker.
export async function assertTestDatabase(c) {
  await assertLocalServer(c);
  const db = (await c.query('select current_database() as d')).rows[0].d;
  if (db !== DB) throw new Error(`REFUSING: connected to database "${db}", expected "${DB}".`);
  let m;
  try { m = (await c.query(`select value from bcb_local.marker where key = 'environment'`)).rows[0]; }
  catch { throw new Error('REFUSING: the environment marker table is missing; this is not the BCB local test database.'); }
  if (!m || m.value !== MARKER_VALUE) throw new Error('REFUSING: the environment marker has the wrong value.');
  return true;
}

// ---------------------------------------------------------------- reporting
export function stamp() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// What the SUMMARY shows for a failed step: the first line (the error) unless it is only a progress marker, plus the lines that carry the actual
// interruption, SQLSTATE, failed assertions, cleanup result and execution summary. The complete output is always in the numbered .log file.
export function failureSummary(detail) {
  const all = String(detail ?? '').split('\n');
  const key = all.filter((l) => /^(INTERRUPTED|FAILED CHECKS|FAIL |CLEANUP|SUMMARY|NOT RUN:|RESULT: NOT|ERROR|sqlstate:|WATCHDOG)/.test(l));
  const first = all.find((l) => l.trim() !== '') ?? '';
  const lines = /^SCENARIO /.test(first) ? key : [first, ...key.filter((l) => l !== first)];
  const out = (lines.length ? lines : [first]).slice(0, 14).map((l) => l.slice(0, 300));
  if (lines.length > 14) out.push(`... (${lines.length - 14} more lines; see the numbered log)`);
  return out;
}

export class Report {
  constructor(stage) {
    this.stage = stage; this.items = []; this.stopped = false;
    // The run folder is RESERVED atomically: mkdirSync without "recursive" fails with EEXIST if the folder already exists (even if another process just created it),
    // and then the next suffix is tried. A run therefore never shares, reuses or overwrites another run's folder. The first folder of a given second keeps the plain
    // name (<timestamp>-<stage>); a clash gets -2, -3, ... after the stage name.
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    const base = path.join(RESULTS_DIR, `${stamp()}-${stage}`);
    let dir = base;
    for (let n = 2; ; n++) {
      try { fs.mkdirSync(dir); break; }
      catch (e) { if (e.code !== 'EEXIST' || n > 1000) throw e; dir = `${base}-${n}`; }
    }
    this.dir = dir;
  }
  // Streaming log for a long-running step: the numbered file exists from the start and every chunk is appended as it arrives, so the output survives an
  // interrupted or killed run. When the step finishes, add() rewrites the same file (same name and number) with the final result and the complete output.
  streamStart(name) {
    const n = String(this.items.length + 1).padStart(2, '0');
    const file = path.join(this.dir, `${n}-${name.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 60)}.log`);
    fs.writeFileSync(file, `${name}\nRESULT: RUNNING (if this line is still here, the run was interrupted; the output below is what had arrived)\n\n`);
    return { file, write: (text) => { try { fs.appendFileSync(file, text); } catch { /* the final add() rewrites the complete log */ } } };
  }
  add(name, status, detail = '', extra = {}) {
    const n = String(this.items.length + 1).padStart(2, '0');
    this.items.push({ n, name, status, detail, ...extra });
    const safe = name.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 60);
    fs.writeFileSync(path.join(this.dir, `${n}-${safe}.log`), `${name}\nRESULT: ${status}\n${extra.ms != null ? `time: ${extra.ms} ms\n` : ''}\n${detail}\n`);
    console.log(`  [${status.padEnd(7)}] ${name}`);
    if (status === 'FAIL') { this.stopped = true; }
  }
  notRun(name, why) { this.add(name, 'NOT RUN', why); }
  finish() {
    const count = (s) => this.items.filter((i) => i.status === s).length;
    const lines = [`BCB local test run: ${this.stage}`, `Finished: ${new Date().toString()}`, '',
      `PASS: ${count('PASS')}   FAIL: ${count('FAIL')}   NOT RUN: ${count('NOT RUN')}`, ''];
    for (const i of this.items) lines.push(`[${i.status.padEnd(7)}] ${i.n} ${i.name}${i.status === 'FAIL' ? '\n' + failureSummary(i.detail).map((l) => '          ' + l).join('\n') : ''}${i.status === 'NOT RUN' ? '  (' + i.detail + ')' : ''}`);
    lines.push('', count('FAIL') ? 'OVERALL: FAIL - stopped at the first failure; see the numbered .log files in this folder.' : (count('NOT RUN') ? 'OVERALL: PASS for everything that ran (some steps NOT RUN, listed above).' : 'OVERALL: PASS'));
    lines.push('', `Logs folder: ${this.dir}`, 'Passwords are never written to these logs.');
    const text = lines.join('\n');
    fs.writeFileSync(path.join(this.dir, 'SUMMARY.txt'), text);
    fs.writeFileSync(path.join(RESULTS_DIR, 'LATEST-SUMMARY.txt'), text);
    console.log('\n' + text);
    return count('FAIL') === 0;
  }
}

// ---------------------------------------------------------------- running SQL files
// Each suite gets its own fresh connection (as the restricted owner role). Suites end by raising an exception that begins
// "ROLLED BACK - ALL PASS" (or "ALL PASS" for the privileges suite); anything else is a FAIL.
export async function runSuite(ownerPassword, file) {
  const t0 = Date.now();
  const c = await connect({ user: OWNER, password: ownerPassword, database: DB });
  try {
    await assertTestDatabase(c);
    await c.query(readSql(file));
    return { status: 'FAIL', detail: 'The suite finished without reporting a result (it should always end with a ROLLED BACK message).', ms: Date.now() - t0 };
  } catch (e) {
    const m = String(e.message || e);
    const ok = /^(ROLLED BACK - )?ALL PASS/.test(m);
    // On a failure, add PostgreSQL's own error context (SQLSTATE, PL/pgSQL call stack, hint). These never contain connection credentials.
    const ctx = ok ? '' : [e.code ? 'sqlstate: ' + e.code : '', e.where ? 'where: ' + e.where : '', e.hint ? 'hint: ' + e.hint : '', e.position ? 'position: ' + e.position : ''].filter(Boolean).join('\n');
    return { status: ok ? 'PASS' : 'FAIL', detail: (m + (ctx ? '\n' + ctx : '')).slice(0, 20000), ms: Date.now() - t0 };
  } finally { await c.end().catch(() => {}); }
}

export async function runScript(ownerPassword, file) {   // a migration/rollback file that must succeed
  const t0 = Date.now();
  const c = await connect({ user: OWNER, password: ownerPassword, database: DB });
  try {
    await assertTestDatabase(c);
    await c.query(readSql(file));
    return { status: 'PASS', detail: 'applied without error', ms: Date.now() - t0 };
  } catch (e) {
    return { status: 'FAIL', detail: String(e.message || e) + (e.where ? '\nwhere: ' + e.where : '') + (e.position ? '\nposition: ' + e.position : ''), ms: Date.now() - t0 };
  } finally { await c.end().catch(() => {}); }
}
