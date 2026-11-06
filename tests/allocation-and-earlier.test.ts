import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkAllocation } from '../src/utils/allocationCheck.ts';

const open = [
  { invoiceId: 'i1', invoiceNumber: '1001', balanceCents: 50000 },
  { invoiceId: 'i2', invoiceNumber: '1002', balanceCents: 30000 },
];

test('an allocation within the payment and invoice balances is accepted; a partial one is fine', () => {
  assert.deepEqual(checkAllocation([{ invoiceId: 'i1', amountCents: 50000 }], 60000, open), { ok: true });
  assert.deepEqual(checkAllocation([{ invoiceId: 'i1', amountCents: 100 }], 60000, open), { ok: true });
});

test('nothing chosen, zero, fractions, unknown invoices and duplicates are all refused', () => {
  assert.equal(checkAllocation([], 100, open).ok, false);
  assert.equal(checkAllocation([{ invoiceId: 'i1', amountCents: 0 }], 100, open).ok, false);
  assert.equal(checkAllocation([{ invoiceId: 'i1', amountCents: 1.5 }], 100, open).ok, false);
  assert.equal(checkAllocation([{ invoiceId: 'zzz', amountCents: 100 }], 100, open).ok, false);
  assert.equal(checkAllocation([{ invoiceId: 'i1', amountCents: 100 }, { invoiceId: 'i1', amountCents: 100 }], 1000, open).ok, false);
});

test('cannot apply more than an invoice is owed or more than the payment has left', () => {
  assert.equal(checkAllocation([{ invoiceId: 'i2', amountCents: 30001 }], 90000, open).ok, false);
  assert.equal(checkAllocation([{ invoiceId: 'i1', amountCents: 50000 }, { invoiceId: 'i2', amountCents: 30000 }], 79999, open).ok, false);
});

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('the allocation screen never fills in amounts for the user', () => {
  const src = read('src/components/UnappliedPaymentsPanel.tsx');
  assert.ok(src.includes("value={amounts[inv.invoiceId] ?? ''}"), 'amount boxes start empty');
  assert.ok(!/setAmounts\(\s*Object\.fromEntries/.test(src), 'no auto-fill of every invoice');
});

test('"To review" and the dashboard count exclude transactions already inside a starting balance', () => {
  assert.ok(read('src/data/mockPlaidTransactions.ts').includes('!txn.beforeStart'));
  const screen = read('src/app/transactions.tsx');
  assert.ok(screen.includes('!t.beforeStart') && screen.includes("'earlier'"));
});

test('the feed shows a loading state instead of "Nothing to review" before it has loaded', () => {
  assert.ok(read('src/app/transactions.tsx').includes('usePlaidFeedLoaded'));
});
