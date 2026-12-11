import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  isCreditCardSubtype,
  linkAccountFilters,
  parseLinkKind,
  selectAccountsForLink,
  sumCashBalances,
} from '../src/utils/plaidLinkPlan.ts';

const none = new Set<string>();
const checking = { account_id: 'chk-new', subtype: 'checking' };
const savings = { account_id: 'sav-new', subtype: 'savings' };
const card = { account_id: 'card-1', subtype: 'credit card' };
const loan = { account_id: 'loan-1', subtype: 'mortgage' };

test('default link allows checking, savings and credit card', () => {
  const f = linkAccountFilters('bank');
  assert.deepEqual(f.depository?.account_subtypes, ['checking', 'savings']);
  assert.deepEqual(f.credit.account_subtypes, ['credit card']);
});

test('card link shows credit cards only', () => {
  const f = linkAccountFilters('card') as Record<string, unknown>;
  assert.equal(f.depository, undefined);
  assert.deepEqual((f.credit as { account_subtypes: string[] }).account_subtypes, ['credit card']);
});

test('unknown link kind falls back to the normal bank link', () => {
  assert.equal(parseLinkKind('card'), 'card');
  assert.equal(parseLinkKind('anything'), 'bank');
  assert.equal(parseLinkKind(undefined), 'bank');
});

test('a card-only link never stores Checking/Savings, even if Plaid returns them (no duplicates)', () => {
  const out = selectAccountsForLink('card', [checking, savings, card, loan], none);
  assert.deepEqual(out.map((a) => a.account_id), ['card-1']);
});

test('default link drops loans and other non-cash, non-card types', () => {
  const out = selectAccountsForLink('bank', [checking, card, loan], none);
  assert.deepEqual(out.map((a) => a.account_id), ['chk-new', 'card-1']);
});

test('an account whose Plaid id is already stored is never stored twice', () => {
  const out = selectAccountsForLink('card', [card], new Set(['card-1']));
  assert.equal(out.length, 0);
});

test('identity is the Plaid account id, not the name or type', () => {
  // Same type as an existing account but a different Plaid id: still accepted as a distinct account.
  const second = { account_id: 'card-2', subtype: 'credit card' };
  const out = selectAccountsForLink('card', [card, second], new Set(['card-1']));
  assert.deepEqual(out.map((a) => a.account_id), ['card-2']);
});

test('credit card subtype detection matches Plaid and the database seed rule', () => {
  assert.equal(isCreditCardSubtype('credit card'), true);
  assert.equal(isCreditCardSubtype('Credit Card'), true);
  assert.equal(isCreditCardSubtype('checking'), false);
  assert.equal(isCreditCardSubtype(null), false);
});

test('card balances are never added to cash', () => {
  const total = sumCashBalances([
    { balance: 11000, subtype: 'checking' },
    { balance: 21000, subtype: 'savings' },
    { balance: 5000, subtype: 'credit card' },
    { balance: 100, subtype: null },
  ]);
  assert.equal(total, 32100);
});

test('wiring: routes use the plan; exchange removes an empty item; seed maps credit card to liability', () => {
  const token = readFileSync(new URL('../api/plaid-create-link-token.ts', import.meta.url), 'utf8');
  const exchange = readFileSync(new URL('../api/plaid-exchange-public-token.ts', import.meta.url), 'utf8');
  assert.match(token, /linkAccountFilters\(kind\)/);
  assert.match(token, /parseLinkKind\(req\.body\?\.kind\)/);
  assert.match(exchange, /selectAccountsForLink\(kind, accounts, known\)/);
  assert.match(exchange, /itemRemove/);
  assert.match(exchange, /accepted\.map\(/);
  // The exchange must check for an empty selection BEFORE it inserts the plaid_items row.
  assert.ok(exchange.indexOf('accepted.length === 0') < exchange.indexOf("from('plaid_items').insert"));
  const migrations = readdirMigrationsText();
  assert.match(migrations, /in \('credit card','credit'\) then 'liability'/);
});

function readdirMigrationsText(): string {
  // Concatenate every migration file so the check survives file renames.
  const dir = new URL('../db/migrations/', import.meta.url);
  return readdirSync(dir).map((f: string) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
}
