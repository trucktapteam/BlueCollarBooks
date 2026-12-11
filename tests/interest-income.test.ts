import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('transactions screen offers "Bank interest earned" only for money in on bank accounts', () => {
  const src = read('src/app/transactions.tsx');
  assert.match(src, /key: 'interest' as ResolveKind, label: 'Bank interest earned'/);
  assert.match(src, /kind === 'bank'\s*\n?\s*\? \[\{ key: 'interest'/);
  // not offered among the money-out choices
  const out = src.slice(src.indexOf('const outChoices'), src.indexOf('const inChoices'));
  assert.ok(!out.includes('interest'));
  assert.match(src, /interest: 'bank interest earned'/);
});

test('interest is a known resolve kind and activity kind', () => {
  assert.match(read('src/data/mockPlaidTransactions.ts'), /\| 'refund'\s*\n\s*\| 'interest'/);
  assert.match(read('src/data/moveMoney.ts'), /\| 'interest'/);
  assert.match(read('src/components/MoneyActivityList.tsx'), /Bank interest earned/);
  assert.match(read('src/components/ReconciliationPanel.tsx'), /interest: 'Bank interest earned'/);
});

test('interest cannot be voided from the activity list (only via the bank feed undo)', () => {
  const mv = read('src/data/moveMoney.ts');
  assert.match(mv, /case 'interest':\s*\n\s*\/\/[^\n]*\n\s*throw new Error/);
  assert.match(read('src/components/MoneyActivityList.tsx'), /item\.kind !== 'interest'/);
});

test('reports show Interest Income on its own line, not inside money collected', () => {
  const src = read('src/app/reports.tsx');
  assert.match(src, /'Interest Income': 'Bank interest earned'/);
  assert.match(src, /line\.name !== INTEREST_INCOME_NAME/);
  assert.match(src, /Bank interest earned<\/Text>/);
});

test('migration posts Dr bank / Cr Interest Income and keeps invoice/payment/owner out of it', () => {
  const sql = read('db/migrations/2026-12-12_interest_income.sql');
  assert.match(sql, /jsonb_build_object\(r\.account_id::text, r\.amount_cents\), jsonb_build_object\(r\.income_account_id::text, r\.amount_cents\)/);
  assert.match(sql, /'interest_income'/);
  assert.match(sql, /a\.type <> 'asset'/); // bank/savings assets only, never cards
  assert.match(sql, /revoke all on function[^;]*public\._write_interest[^;]*from public, anon, authenticated/);
  assert.ok(!/insert into public\.(payments|invoices|owner_transactions)/.test(sql));
  assert.match(sql, /alter view public\.bank_feed set \(security_invoker = true\)/);
  assert.match(sql, /alter view public\.money_activity set \(security_invoker = true\)/);
  assert.match(sql, /alter view public\.reconciliation_unlinked_items set \(security_invoker = true\)/);
});
