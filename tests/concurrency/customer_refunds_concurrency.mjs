// Two-session concurrency tests for customer refunds (Phase 1). *** NOT RUN YET ***
// Proves (or disproves) locking with REAL concurrent transactions; a single-session SQL file cannot.
//
// Run it through tools/local-db (2-Run-Phase1-Tests.bat). It only runs against the LOCAL test database: the runner has
// already verified the host, database name and environment marker and passes the connection through PG* environment
// variables (no connection string, so no password ever appears in a command line or log). Exits with "NOT RUN" otherwise.
// Not named *.test.ts so `npm test` does not pick it up. Creates its own two synthetic users (U and U2 below) and always cleans them up.
// Output: one line per check as it happens, a marker per scenario, then a SUMMARY (passed / failed / scenarios completed / not run), the failing
// stage with SQLSTATE and message if the run was interrupted, and a CLEANUP line. Exit code 0 only if every scenario completed, nothing failed
// and cleanup succeeded. An interrupted run is never reported as a success.
if (process.env.BCB_LOCAL_TEST_CONFIRMED !== '1' || process.env.PGDATABASE !== 'bcb_local_test' || !['127.0.0.1', 'localhost', '::1'].includes(process.env.PGHOST || '')) {
  console.error('NOT RUN: this script only runs through tools/local-db against the local test database (bcb_local_test on this computer).');
  process.exit(2);
}
if (!process.env.PG_MODULE) { console.error('NOT RUN: PG_MODULE (path to the pg package) is not set.'); process.exit(2); }
const pg = (await import(process.env.PG_MODULE)).default;

const { Client } = pg;
const U = '00000000-0000-4000-8000-0000000000c1';
const U2 = '00000000-0000-4000-8000-0000000000c2';   // second synthetic user (scenario 8)
const results = []; const failures = [];
// ---- progress tracking (so an interrupted run still says exactly what ran) ----
const SCENARIOS = ['0 READ COMMITTED guard', '1 two refunds, one payment', '2 two payments, one invoice', '3 refund vs void_payment', '4 refund vs update_payment',
  '5 refund vs apply_payment_to_invoices', '6 refund vs invoice edit / return to Draft', '7 stress: 12 concurrent refunds', '8 concurrent first-time provisioning', '9 ledger balance invariant'];
const completed = []; let current = null;
const closeScenario = () => { if (current) { completed.push(current); console.log('SCENARIO COMPLETE: ' + current); current = null; } };
const openScenario = (i) => { closeScenario(); current = SCENARIOS[i]; console.log('SCENARIO START: ' + current); };
// ---- sessions: every connection is registered so cleanup can reach all of them; every query we start in a scenario can be awaited ----
const clients = []; const pending = new Set();
const track = (promise) => { pending.add(promise); promise.then(() => pending.delete(promise), () => pending.delete(promise)); return promise; };
const mk = async () => {   // reads PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE
  const c = new Client(); await c.connect(); clients.push(c);
  const realEnd = c.end.bind(c); c.closed = false; c.end = async () => { if (c.closed) return; c.closed = true; await realEnd(); };   // ending twice is harmless
  c.inflight = 0; const realQuery = c.query.bind(c);   // statements currently running on this session (a session with 0 may still hold locks in an open transaction)
  c.query = (...args) => { c.inflight++; const pr = realQuery(...args); const done = () => { c.inflight--; }; Promise.resolve(pr).then(done, done); return pr; };
  return c;
};
const asUser = async (c) => { await c.query('begin isolation level read committed'); await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U, role: 'authenticated' })]); await c.query('set local role authenticated'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (name, ok, extra = '') => { const line = ok ? 'PASS ' + name : 'FAIL ' + name + ' ' + extra; (ok ? results : failures).push(line); console.log(line); return ok; };
const run = async (c, sql, params) => { try { return { ok: true, rows: (await c.query(sql, params)).rows }; } catch (e) { return { ok: false, code: e.code, msg: e.message }; } };

const setup = async (c) => {
  await c.query(`delete from auth.users where id = $1`, [U]); // cascades test data
  await c.query(`insert into auth.users (id,email,aud,role) values ($1,'conc@example.invalid','authenticated','authenticated')`, [U]);
  await c.query(`insert into plaid_items (id,user_id,item_id,access_token) values ('pi-c',$1,'item-c','x')`, [U]);
  await c.query(`insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values ('bkc',$1,'Checking','1111',0,'x',null,'item-c','pac')`, [U]);
  await c.query(`select seed_chart_of_accounts($1)`, [U]);
  await c.query(`insert into customers (id,user_id,name) values ('cc',$1,'Conc Co')`, [U]);
};
const acct = async (c) => (await c.query(`select id from accounts where user_id=$1 and bank_account_id='bkc'`, [U])).rows[0].id;

// Create a committed payment applied to one invoice (as the user).
let seq = 0;
const mkPayment = async (c, chk, invId, amount, applied) => {
  await asUser(c);
  const n = ++seq;
  // An invoice is created only when part of the payment is applied to it. An unapplied payment (applied = 0) has no invoice, exactly like the SQL suite's
  // unapplied payments; invoice validation (total must be greater than zero before an invoice can be sent) is never bypassed.
  if (applied > 0) await c.query(`select save_invoice($1::jsonb, '[]'::jsonb)`, [JSON.stringify({ id: invId, invoice_number: 'C' + n, customer: 'Conc Co', customer_id: 'cc', amount: applied, status: 'Sent', invoice_date: '2026-06-01' })]);
  const r = await c.query(`select record_payment('cc','2026-06-10',$1,$2,$3::jsonb,'check','#'||$4::text,null) id`, [amount, chk, JSON.stringify(applied ? [{ invoice_id: invId, amount_cents: applied }] : []), String(n)]);
  await c.query('commit');
  return r.rows[0].id;
};

// Hold a transaction open after doing work, so a second session must wait on the locks. Returns {first, second} outcomes.
// `holdMs` is how long session 1 keeps its transaction open before committing; session 2 starts after 300ms.
const race = async (c1, c2, step1, step2, holdMs = 1500) => {
  await asUser(c1); await asUser(c2);
  const r1 = await run(c1, step1.sql, step1.params);
  const t0 = Date.now();
  const p2 = track(run(c2, step2.sql, step2.params).then((r) => ({ ...r, waited: Date.now() - t0 })));
  await sleep(holdMs);
  const blocked = (await run(c1, `select count(*)::int n from pg_locks where not granted`)).rows?.[0]?.n ?? 0;
  const c1end = r1.ok ? await run(c1, 'commit') : await run(c1, 'rollback');
  const r2 = await p2;
  const c2end = r2.ok ? await run(c2, 'commit') : await run(c2, 'rollback');
  return { r1, r2, c1end, c2end, blocked };
};

const main = async () => {
  const [admin, s1, s2] = [await mk(), await mk(), await mk()];
  let fatal = null;
  try {
    await setup(admin);
    const chk = await acct(admin);
    const rec = (p, inv, amt) => ({ sql: `select record_customer_refund($1,$2,'2026-07-01',$3,$4,null)`, params: [p, inv, amt, chk] });

    openScenario(0);   // READ COMMITTED guard
    await s1.query('begin isolation level repeatable read'); await s1.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U, role: 'authenticated' })]); await s1.query('set local role authenticated');
    const rr = await run(s1, `select record_customer_refund(gen_random_uuid(), null, '2026-07-01', 1, $1, null)`, [chk]); await s1.query('rollback');
    check('refund refuses to run under REPEATABLE READ (55000)', !rr.ok && rr.code === '55000', JSON.stringify(rr));

    openScenario(1);   // 1. Two over-refunds of the same payment: exactly one wins
    let p = await mkPayment(admin, chk, 'ia1', 10000, 10000);
    let o = await race(s1, s2, rec(p, 'ia1', 6000), rec(p, 'ia1', 6000));
    check('1 same payment: exactly one of two 60.00 refunds of a 100.00 payment succeeds', [o.r1.ok, o.r2.ok].filter(Boolean).length === 1, JSON.stringify(o));
    check('1 same payment: the loser fails with a limit error (23514), not a deadlock', o.r1.ok ? (!o.r2.ok && o.r2.code === '23514') : (!o.r1.ok), JSON.stringify(o));
    check('1 same payment: the second session actually waited for the first', o.r2.waited >= 1000, 'waited=' + o.r2.waited);

    openScenario(2);   // 2. Refunds on two payments applied to the same invoice: both fit, total capped at invoice amount
    await asUser(admin);
    await admin.query(`select save_invoice($1::jsonb,'[]'::jsonb)`, [JSON.stringify({ id: 'ib1', invoice_number: 'B1', customer: 'Conc Co', customer_id: 'cc', amount: 10000, status: 'Sent', invoice_date: '2026-06-01' })]);
    const pa = (await admin.query(`select record_payment('cc','2026-06-10',6000,$1,$2::jsonb,'check','#a',null) id`, [chk, JSON.stringify([{ invoice_id: 'ib1', amount_cents: 6000 }])])).rows[0].id;
    const pb = (await admin.query(`select record_payment('cc','2026-06-11',4000,$1,$2::jsonb,'check','#b',null) id`, [chk, JSON.stringify([{ invoice_id: 'ib1', amount_cents: 4000 }])])).rows[0].id;
    await admin.query('commit');
    o = await race(s1, s2, rec(pa, 'ib1', 6000), rec(pb, 'ib1', 4000));
    const total = (await admin.query(`select coalesce(sum(amount_cents),0)::int s from customer_refunds where invoice_id='ib1' and voided_at is null`)).rows[0].s;
    check('2 different payments, same invoice: both refunds succeed and the total equals the invoice amount', o.r1.ok && o.r2.ok && total === 10000, JSON.stringify(o) + ' total=' + total);

    openScenario(3);   // 3. Refund vs void_payment (both orders)
    for (const order of ['refund-first', 'void-first']) {
      p = await mkPayment(admin, chk, 'iv' + order, 5000, 0);
      const refund = rec(p, null, 3000), voidp = { sql: `select void_payment($1)`, params: [p] };
      o = await (order === 'refund-first' ? race(s1, s2, refund, voidp) : race(s1, s2, voidp, refund));
      const live = (await admin.query(`select count(*)::int n from customer_refunds where payment_id=$1 and voided_at is null`, [p])).rows[0].n;
      const voided = (await admin.query(`select voided_at is not null v from payments where id=$1`, [p])).rows[0].v;
      check(`3 refund vs void_payment (${order}): never a live refund on a voided payment`, !(live > 0 && voided), `live=${live} voided=${voided}`);
      check(`3 refund vs void_payment (${order}): exactly one of the two succeeds`, [o.r1.ok, o.r2.ok].filter(Boolean).length === 1, JSON.stringify(o));
    }

    openScenario(4);   // 4. Refund vs update_payment (financial change)
    p = await mkPayment(admin, chk, 'iu1', 5000, 0);
    o = await race(s1, s2, rec(p, null, 1000), { sql: `select update_payment($1,'cc','2026-06-10',9000,$2,'[]'::jsonb,'check','#u',null)`, params: [p, chk] });
    const amt = (await admin.query(`select amount_cents::int a from payments where id=$1`, [p])).rows[0].a;
    const liveSum = (await admin.query(`select coalesce(sum(amount_cents),0)::int s from customer_refunds where payment_id=$1 and voided_at is null`, [p])).rows[0].s;
    check('4 refund vs update_payment: a refunded payment never has its amount changed afterwards (state consistent)', !(liveSum > 0 && amt !== 5000), `amt=${amt} refunded=${liveSum}`);

    openScenario(5);   // 5. Refund vs apply_payment_to_invoices (consuming the unapplied money being refunded)
    await asUser(admin);
    await admin.query(`select save_invoice($1::jsonb,'[]'::jsonb)`, [JSON.stringify({ id: 'iap', invoice_number: 'AP', customer: 'Conc Co', customer_id: 'cc', amount: 5000, status: 'Sent', invoice_date: '2026-06-01' })]);
    p = (await admin.query(`select record_payment('cc','2026-06-10',5000,$1,'[]'::jsonb,'check','#ap',null) id`, [chk])).rows[0].id; await admin.query('commit');
    o = await race(s1, s2, rec(p, null, 5000), { sql: `select apply_payment_to_invoices($1,'[{"invoice_id":"iap","amount_cents":5000}]'::jsonb)`, params: [p] });
    const applied = (await admin.query(`select coalesce(sum(amount_cents),0)::int s from payment_applications where payment_id=$1`, [p])).rows[0].s;
    const refunded = (await admin.query(`select coalesce(sum(amount_cents),0)::int s from customer_refunds where payment_id=$1 and voided_at is null`, [p])).rows[0].s;
    check('5 refund vs apply: applied + overpayment-refunded never exceeds the payment', applied + refunded <= 5000, `applied=${applied} refunded=${refunded}`);

    openScenario(6);   // 6. Refund vs invoice edit and vs return-to-Draft, both orders
    for (const [label, sql] of [['amount edit', `select save_invoice('{"id":"ie","invoice_number":"E","customer":"Conc Co","customer_id":"cc","amount":9999,"status":"Sent","invoice_date":"2026-06-01"}'::jsonb,'[]'::jsonb)`], ['return to Draft', `select set_invoice_status('ie','Draft')`]]) {
      for (const order of ['refund-first', 'invoice-first']) {
        const inv = 'ie'; await asUser(admin);
        const id = inv + label.length + order.length;   // unique invoice id per (label, order)
        const num = 'E' + id;                            // unique invoice NUMBER per fixture (numbers are unique per user), reused unchanged by the edit below
        await admin.query(`select save_invoice($1::jsonb,'[]'::jsonb)`, [JSON.stringify({ id, invoice_number: num, customer: 'Conc Co', customer_id: 'cc', amount: 5000, status: 'Sent', invoice_date: '2026-06-01' })]);
        const pay = (await admin.query(`select record_payment('cc','2026-06-10',5000,$1,$2::jsonb,'check','#e',null) id`, [chk, JSON.stringify([{ invoice_id: id, amount_cents: 5000 }])])).rows[0].id; await admin.query('commit');
        const edit = { sql: sql.replace(/'ie'/g, `'${id}'`).replace(/"id":"ie"/, `"id":"${id}"`).replace(/"invoice_number":"E"/, `"invoice_number":"${num}"`), params: [] };
        const refund = rec(pay, id, 5000);
        o = await (order === 'refund-first' ? race(s1, s2, refund, edit) : race(s1, s2, edit, refund));
        const st = (await admin.query(`select amount::int a, status from invoices where id=$1`, [id])).rows[0];
        const refundedAmt = (await admin.query(`select coalesce(sum(amount_cents),0)::int s from customer_refunds where invoice_id=$1 and voided_at is null`, [id])).rows[0].s;
        check(`6 refund vs invoice ${label} (${order}): a refunded invoice never ends up changed/Draft`, !(refundedAmt > 0 && (st.a !== 5000 || st.status === 'Draft')), JSON.stringify({ st, refundedAmt, o }));
      }
    }

    openScenario(7);   // 7. Stress: 12 workers x refunds on the same payment; invariant must hold, no unexpected error codes
    p = await mkPayment(admin, chk, 'istress', 12000, 12000);
    const workers = await Promise.all(Array.from({ length: 12 }, mk));
    const outs = await Promise.all(workers.map((w) => track((async () => { await asUser(w); const r = await run(w, rec(p, 'istress', 2000).sql, rec(p, 'istress', 2000).params); await run(w, r.ok ? 'commit' : 'rollback'); return r; })())));
    await Promise.all(workers.map((w) => w.end()));
    const okN = outs.filter((r) => r.ok).length;
    const sumS = (await admin.query(`select coalesce(sum(amount_cents),0)::int s from customer_refunds where payment_id=$1 and voided_at is null`, [p])).rows[0].s;
    check('7 stress: exactly 6 of 12 concurrent 20.00 refunds fit a 120.00 payment', okN === 6 && sumS === 12000, `ok=${okN} sum=${sumS}`);
    check('7 stress: every failure is a limit error (23514); no deadlock (40P01) or serialization (40001)', outs.filter((r) => !r.ok).every((r) => r.code === '23514'), JSON.stringify(outs.filter((r) => !r.ok).map((r) => r.code)));

    openScenario(8);   // 8. Provisioning: two sessions seeding the same brand-new user at once (with a name collision) create exactly one system account
    await admin.query(`delete from auth.users where id = $1`, [U2]);
    await admin.query(`insert into auth.users (id,email,aud,role) values ($1,'conc2@example.invalid','authenticated','authenticated')`, [U2]);
    await admin.query(`insert into accounts (user_id,name,type) values ($1,'Sales Refunds & Adjustments','expense')`, [U2]);
    await s1.query('begin'); await s2.query('begin');
    // Both seeds are issued back to back, so they genuinely run at the same time and contend for the per-user advisory lock (held until the transaction ends).
    // Each session commits (or rolls back) as soon as ITS OWN statement finishes. Waiting for both statements before committing either would deadlock the
    // harness: the session holding the lock would stay open while the other waits for it. The session that wins the lock keeps it for SEED_HOLD_MS after its
    // statement finishes, so the other one is demonstrably blocked on it and then proceeds once the first has committed.
    const SEED_HOLD_MS = 400;
    const seedT0 = Date.now();
    const seeder = (c) => track(run(c, `select seed_chart_of_accounts($1)`, [U2]).then(async (r) => {
      const finishedAfter = Date.now() - seedT0;
      await sleep(SEED_HOLD_MS);
      await run(c, r.ok ? 'commit' : 'rollback');
      return { ...r, finishedAfter };
    }));
    const [x1, x2] = await Promise.all([seeder(s1), seeder(s2)]);
    console.log(`INFO scenario 8: statements finished after ${x1.finishedAfter} ms and ${x2.finishedAfter} ms (the later one waited for the first session's commit; lock-hold ${SEED_HOLD_MS} ms)`);
    const sysN = (await admin.query(`select count(*)::int n from accounts where user_id=$1 and system_key='sales_refunds'`, [U2])).rows[0].n;
    const userAcct = (await admin.query(`select type, system_key from accounts where user_id=$1 and name='Sales Refunds & Adjustments'`, [U2])).rows;
    check('8 concurrent first-time seeding creates exactly one system account and leaves the user-created one alone', x1.ok && x2.ok && sysN === 1 && userAcct.length === 1 && userAcct[0].type === 'expense' && userAcct[0].system_key === null, JSON.stringify({ x1, x2, sysN, userAcct }));
    await admin.query(`delete from auth.users where id = $1`, [U2]);

    openScenario(9);   // Global invariant on everything the script created
    const bad = (await admin.query(`select count(*)::int n from journal_lines where user_id=$1 group by entry_id having sum(debit_cents) <> sum(credit_cents)`, [U])).rows.length;
    check('every journal entry created by the concurrency run balances', bad === 0);
    closeScenario();
  } catch (e) {
    fatal = e;   // reported below, after cleanup; the run is NOT successful
  }
  const problems = await cleanUp(admin);
  report(fatal, problems);
};

// Cleanup never throws and never hides an error: every problem is collected and reported on the CLEANUP line.
const cleanUp = async (admin) => {
  const problems = [];
  const note = (what, e) => problems.push(`${what}: ${e.code ? e.code + ' ' : ''}${e.message}`);
  const endTx = async (c, label) => { for (const sql of ['rollback', 'reset role']) { try { await c.query(sql); } catch (e) { note(`${label} "${sql}"`, e); } } };
  // 1. roll back every IDLE session first (nothing running on it). An idle session can still hold locks in an open transaction, and a statement
  //    blocked on those locks would otherwise never finish; this releases them so the blocked statements can complete.
  const idle = clients.filter((c) => !c.closed && c.inflight === 0);
  for (const c of idle) await endTx(c, 'idle session');
  // 2. now let every statement a scenario started finish
  await Promise.allSettled([...pending]);
  // 3. roll back whatever is still open and reset roles on EVERY session still open (statements are finished, so this cannot queue behind a blocked one)
  for (const c of clients) { if (c.closed) continue; if (c.inflight > 0) { problems.push('a session still had a statement running after the wait; it was not rolled back'); continue; } await endTx(c, 'session'); }
  // 4. delete ONLY the two named synthetic users' data, in dependency order, in one transaction: bank accounts, then Plaid items (the plaid_items -> users
  //    foreign key has no cascade, and bank_accounts reference plaid_items), then the users (everything else cascades). No constraint or trigger is disabled.
  //    lock_timeout only bounds cleanup so it can never hang the run; if it trips, that is reported as a cleanup failure.
  try {
    await admin.query(`begin`); await admin.query(`set local lock_timeout = '15s'`);
    const ids = [[U, U2]];
    const b = await admin.query(`delete from bank_accounts where user_id = any($1::uuid[]) returning id`, ids);
    const pi = await admin.query(`delete from plaid_items where user_id = any($1::uuid[]) returning id`, ids);
    const us = await admin.query(`delete from auth.users where id = any($1::uuid[]) returning id`, ids);
    await admin.query(`commit`);
    console.log(`cleanup: removed ${b.rowCount} bank account(s), ${pi.rowCount} Plaid item(s), ${us.rowCount} synthetic user(s) (${U}, ${U2} if present)`);
  } catch (e) { note('deleting the synthetic test data', e); try { await admin.query('rollback'); } catch (e2) { note('rolling back the failed cleanup', e2); } }
  // 5. verify nothing of theirs is left
  try {
    const v = (await admin.query(`select (select count(*)::int from auth.users where id = any($1::uuid[])) users, (select count(*)::int from customers where user_id = any($1::uuid[])) customers,
      (select count(*)::int from invoices where user_id = any($1::uuid[])) invoices, (select count(*)::int from payments where user_id = any($1::uuid[])) payments,
      (select count(*)::int from customer_refunds where user_id = any($1::uuid[])) customer_refunds, (select count(*)::int from payment_application_history where user_id = any($1::uuid[])) history,
      (select count(*)::int from journal_entries where user_id = any($1::uuid[])) journal_entries, (select count(*)::int from journal_lines where user_id = any($1::uuid[])) journal_lines,
      (select count(*)::int from accounts where user_id = any($1::uuid[])) accounts, (select count(*)::int from bank_accounts where user_id = any($1::uuid[])) bank_accounts,
      (select count(*)::int from plaid_items where user_id = any($1::uuid[])) plaid_items`, [[U, U2]])).rows[0];
    const left = Object.entries(v).filter(([, n]) => n > 0);
    if (left.length) problems.push('records still present after cleanup: ' + left.map(([k, n]) => `${k}=${n}`).join(', '));
  } catch (e) { note('verifying cleanup', e); }
  // 6. only now close the sessions
  for (const c of clients) { if (!c.closed) { try { await c.end(); } catch (e) { note('closing a session', e); } } }
  return problems;
};

const report = (fatal, problems) => {
  const notRun = SCENARIOS.filter((n) => !completed.includes(n) && n !== current);
  console.log('');
  console.log(`SUMMARY: ${results.length} checks passed, ${failures.length} failed; ${completed.length} of ${SCENARIOS.length} scenarios completed${current ? `; interrupted in "${current}"` : ''}; ${notRun.length} not run`);
  if (notRun.length) console.log('NOT RUN: ' + notRun.join(' | '));
  if (failures.length) console.error('FAILED CHECKS:\n' + failures.join('\n'));
  if (fatal) console.error(`INTERRUPTED at stage "${current || 'setup'}": SQLSTATE ${fatal.code || 'n/a'}: ${fatal.message}${fatal.where ? '\nwhere: ' + fatal.where : ''}`);
  console.log(problems.length ? 'CLEANUP FAILED:\n' + problems.join('\n') : 'CLEANUP OK: both synthetic users and all their records are gone, no session left in a transaction.');
  const success = !fatal && failures.length === 0 && problems.length === 0 && completed.length === SCENARIOS.length;
  if (success) console.log(`ALL PASS (${results.length} checks, ${completed.length} scenarios)`);
  else console.error('RESULT: NOT SUCCESSFUL');
  process.exit(success ? 0 : 1);
};
main().catch((e) => { console.error('ERROR (before any scenario ran):', e.code ? e.code + ' ' : '', e.message); process.exit(1); });
