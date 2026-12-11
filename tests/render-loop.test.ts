import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deriveInvoiceStatus, refreshStatuses, type StatusHelpers } from '../src/utils/invoiceStatus.ts';
import { rootLooksBlank } from '../src/utils/lastResortRecovery.ts';

// The production crash: useInvoices() rebuilt the invoice array on every render. Dashboard and Reports list that array
// in their data-loading effect, so every render re-ran the effect (3-4 Supabase calls), whose result set state, which
// re-rendered, which rebuilt the array... 329 requests in 7 seconds, then ERR_INSUFFICIENT_RESOURCES and React #185.

type Inv = { id: string; status: string; amount: number; due: string | null; paid: number };
const helpers: StatusHelpers<Inv> = {
  balanceOf: (i) => i.amount - i.paid,
  dueDateOf: (i) => (i.due ? new Date(`${i.due}T12:00:00`) : null),
};
const NOW = new Date('2026-12-10T15:00:00');
const sample = (): Inv[] => [
  { id: 'a', status: 'Draft', amount: 1000, due: '2026-12-01', paid: 0 },
  { id: 'b', status: 'Sent', amount: 1000, due: '2026-12-01', paid: 0 }, // overdue
  { id: 'c', status: 'Sent', amount: 1000, due: '2026-12-10', paid: 0 }, // due today
  { id: 'd', status: 'Sent', amount: 1000, due: '2026-12-31', paid: 0 }, // not yet due
  { id: 'e', status: 'Sent', amount: 1000, due: '2026-12-01', paid: 1000 }, // paid
  { id: 'f', status: 'Sent', amount: 1000, due: null, paid: 0 },
];

// What the code did before the fix, kept here only so the test below proves it would have looped.
function legacyRefresh(invoices: Inv[]): Inv[] {
  return invoices.map((inv) => ({ ...inv, status: deriveInvoiceStatus(inv, NOW, helpers) }));
}

// A faithful model of one screen: each render refreshes the store snapshot and reads it; an effect that lists the
// snapshot as a dependency runs whenever its identity differs from last render; the effect's fetch result sets state,
// which causes the next render. Returns how many times the effect (i.e. the Supabase calls) ran.
function simulateScreen(refresh: (invoices: Inv[]) => Inv[], cap = 500) {
  let snapshot = sample();
  let renders = 0;
  let effectRuns = 0;
  let lastDeps: Inv[] | null = null;
  let rerender = true;
  while (rerender && renders < cap) {
    renders += 1;
    snapshot = refresh(snapshot);
    if (snapshot !== lastDeps) {
      lastDeps = snapshot;
      effectRuns += 1;
      rerender = true; // the fetch resolves and sets state
    } else {
      rerender = false;
    }
  }
  return { renders, effectRuns, hitCap: renders >= cap };
}

test('REPRODUCTION: rebuilding the invoice array on every render makes a data-loading effect run forever', () => {
  const loop = simulateScreen(legacyRefresh);
  assert.equal(loop.hitCap, true);
  assert.ok(loop.effectRuns >= 500, 'one Supabase round of calls per render, without end');
});

test('FIX: with the real refresh, the same screen loads its data once and settles', () => {
  const settled = simulateScreen((invoices) => refreshStatuses(invoices, NOW, helpers));
  assert.equal(settled.hitCap, false);
  // once for the first load, once because the first refresh really did change some statuses, then stable
  assert.ok(settled.effectRuns <= 2, `effect ran ${settled.effectRuns} times`);
});

test('refreshing returns the identical array and invoice objects when no status changed', () => {
  const first = refreshStatuses(sample(), NOW, helpers);
  for (let i = 0; i < 1000; i += 1) {
    assert.equal(refreshStatuses(first, NOW, helpers), first);
  }
  const empty: Inv[] = [];
  assert.equal(refreshStatuses(empty, NOW, helpers), empty, 'an empty store must not get a new array either');
});

test('only invoices whose status really changed are replaced; their neighbours keep identity', () => {
  const start = sample();
  const next = refreshStatuses(start, NOW, helpers);
  assert.notEqual(next, start);
  const status = (id: string) => next.find((i) => i.id === id)!.status;
  assert.deepEqual(
    ['a', 'b', 'c', 'd', 'e', 'f'].map(status),
    ['Draft', 'Overdue', 'Due Today', 'Sent', 'Paid', 'Sent']
  );
  assert.equal(next[0], start[0], 'draft untouched');
  assert.equal(next[3], start[3], 'already-correct invoice untouched');
});

test('a day passing flips a Sent invoice to Due Today and then Overdue, once each', () => {
  const day = (iso: string) => new Date(`${iso}T09:00:00`);
  let invoices: Inv[] = [{ id: 'x', status: 'Sent', amount: 500, due: '2026-12-11', paid: 0 }];
  invoices = refreshStatuses(invoices, day('2026-12-10'), helpers);
  assert.equal(invoices[0].status, 'Sent');
  const dueToday = refreshStatuses(invoices, day('2026-12-11'), helpers);
  assert.equal(dueToday[0].status, 'Due Today');
  assert.equal(refreshStatuses(dueToday, day('2026-12-11'), helpers), dueToday);
  const overdue = refreshStatuses(dueToday, day('2026-12-12'), helpers);
  assert.equal(overdue[0].status, 'Overdue');
});

// The same class of bug can come back through any store hook, so guard all of them.
test('no store hook changes anything while rendering (nothing may run before useSyncExternalStore)', () => {
  const dir = join(import.meta.dirname, '..', 'src', 'data');
  const offenders: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const text = readFileSync(join(dir, file), 'utf8');
    for (const match of text.matchAll(/export function (use\w+)\([^)]*\)\s*\{([\s\S]*?)return useSyncExternalStore\(/g)) {
      const before = match[2].replace(/\/\/.*$/gm, '').trim();
      if (before !== '') offenders.push(`${file}: ${match[1]} runs "${before.slice(0, 60)}" before reading the store`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the invoice store no longer rebuilds its array on read', () => {
  const store = readFileSync(join(import.meta.dirname, '..', 'src', 'data', 'mockInvoices.ts'), 'utf8');
  assert.match(store, /refreshStatuses\(invoicesSnapshot/);
  assert.doesNotMatch(store, /invoicesSnapshot = invoicesSnapshot\.map\(\(inv\) => \{\s*if \(inv\.status === 'Draft'\)/);
});

// ---------------------------------------------------------------- last-resort recovery
test('a blank app area is detected so the plain-DOM recovery panel can appear', () => {
  assert.equal(rootLooksBlank(null), true);
  assert.equal(rootLooksBlank({ childElementCount: 0, textLength: 0 }), true);
  assert.equal(rootLooksBlank({ childElementCount: 1, textLength: 0 }), true);
  assert.equal(rootLooksBlank({ childElementCount: 3, textLength: 400 }), false);
});

test('the root layout holds signed-in screens back until hydration is done, and installs the safety net', () => {
  const layout = readFileSync(join(import.meta.dirname, '..', 'src', 'app', '_layout.tsx'), 'utf8');
  assert.match(layout, /holdForClient = !hydrated && !isPublicRoute && !isAlwaysPublicRoute/);
  assert.match(layout, /installLastResortRecovery\(\)/);
});
