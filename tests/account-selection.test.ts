import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PENDING_TTL_MINUTES,
  buildStagedRows,
  isPendingExpired,
  keepConfirmedAccountRows,
  linkCustomizationParam,
  lookalikeReason,
  pendingExpiry,
  selectAccountsForLink,
  selectionErrorStatus,
} from '../src/utils/plaidLinkPlan.ts';
import { canConfirm, describeOffered, idsToConfirm, initialSelection, toggleSelection, type OfferedAccount } from '../src/utils/accountSelection.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const card3333: OfferedAccount = { plaidAccountId: 'c1', name: 'Bank Credit Card', last4: '3333', subtype: 'credit card', balanceCents: 41000, blockedReason: null };
const card9999: OfferedAccount = { plaidAccountId: 'c2', name: 'Bank Business Credit Card', last4: '9999', subtype: 'credit card', balanceCents: 502000, blockedReason: null };
const blocked: OfferedAccount = { plaidAccountId: 'k1', name: 'Bank Checking', last4: '0000', subtype: 'checking', balanceCents: 11000, blockedReason: 'Looks like X' };

// ---------- selection screen rules ----------
test('nothing is preselected, and nothing can be confirmed until the customer chooses', () => {
  assert.deepEqual(initialSelection(), []);
  assert.equal(canConfirm(initialSelection(), [card3333, card9999]), false);
});

test('choosing one of two returned cards confirms only that card', () => {
  const sel = toggleSelection(initialSelection(), card3333);
  assert.deepEqual(idsToConfirm(sel, [card3333, card9999]), ['c1']);
  assert.equal(canConfirm(sel, [card3333, card9999]), true);
});

test('toggling again unselects; an unselected result cannot be confirmed (cancel path)', () => {
  const on = toggleSelection([], card3333);
  const off = toggleSelection(on, card3333);
  assert.deepEqual(off, []);
  assert.equal(canConfirm(off, [card3333, card9999]), false);
});

test('a blocked (looks-like-existing) account can never be selected or sent', () => {
  assert.deepEqual(toggleSelection([], blocked), []);
  assert.deepEqual(idsToConfirm(['k1', 'c1'], [card3333, blocked]), ['c1']);
  assert.equal(canConfirm(['k1'], [blocked]), false);
});

test('ids that were never offered are dropped before sending', () => {
  assert.deepEqual(idsToConfirm(['nope', 'c2'], [card3333, card9999]), ['c2']);
});

test('plain-language descriptions show what is owed on a card', () => {
  assert.equal(describeOffered(card3333), 'Credit card ending 3333 - you owe $410.00');
  assert.equal(describeOffered(blocked), 'Checking ending 0000 - $110.00');
});

// ---------- staging rules ----------
const existing = [{ name: 'First Platypus Bank Plaid Checking (0000)', last4: '0000', subtype: 'checking', institutionId: 'ins_1' }];
const returned = (id: string, mask: string, subtype: string, current = 1) => ({ account_id: id, name: 'Acct ' + mask, mask, subtype, official_name: null, balances: { current } });

test('an account that looks like one already tracked (same bank, last 4 and kind) is flagged, not merged', () => {
  assert.match(lookalikeReason('ins_1', { mask: '0000', subtype: 'checking' }, existing) ?? '', /already have connected/);
});

test('different bank, different last 4 or different kind is not flagged', () => {
  assert.equal(lookalikeReason('ins_2', { mask: '0000', subtype: 'checking' }, existing), null);
  assert.equal(lookalikeReason('ins_1', { mask: '3333', subtype: 'credit card' }, existing), null);
  assert.equal(lookalikeReason('ins_1', { mask: '0000', subtype: 'savings' }, existing), null);
  assert.equal(lookalikeReason('ins_1', { mask: '', subtype: 'checking' }, existing), null);
  assert.equal(lookalikeReason(null, { mask: '0000', subtype: 'checking' }, existing), null);
});

test('every returned account is staged (offered), none is created; balances become cents', () => {
  const rows = buildStagedRows({
    userId: 'u1', itemId: 'it1', institutionId: 'ins_1', institutionName: 'Bank',
    accounts: [returned('a', '3333', 'credit card', 410), returned('b', '9999', 'credit card', 5020), returned('c', '0000', 'checking', 110)],
    existing,
  });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.balance_cents), [41000, 502000, 11000]);
  assert.deepEqual(rows.map((r) => r.blocked_reason !== null), [false, false, true]);
  assert.ok(rows.every((r) => r.user_id === 'u1' && r.item_id === 'it1'));
});

test('reconnect: an account id we already store is never staged again', () => {
  const out = selectAccountsForLink('bank', [returned('same', '0000', 'checking'), returned('new', '5555', 'savings')], new Set(['same']));
  assert.deepEqual(out.map((a) => a.account_id), ['new']);
});

test('only confirmed accounts may have transactions stored', () => {
  const rows = [{ plaid_account_id: 'c1', id: 't1' }, { plaid_account_id: 'c2', id: 't2' }];
  assert.deepEqual(keepConfirmedAccountRows(rows, new Set(['c1'])).map((r) => r.id), ['t1']);
  assert.deepEqual(keepConfirmedAccountRows(rows, new Set()), []);
});

test('pending connections expire after the TTL and a missing expiry counts as expired', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const exp = pendingExpiry(now);
  assert.equal(exp.getTime() - now.getTime(), PENDING_TTL_MINUTES * 60_000);
  assert.equal(isPendingExpired(exp, now), false);
  assert.equal(isPendingExpired(exp, new Date(exp.getTime() + 1)), true);
  assert.equal(isPendingExpired(null, now), true);
});

test('database refusals map to safe customer messages', () => {
  assert.equal(selectionErrorStatus('42501').status, 404);
  assert.equal(selectionErrorStatus('23505').status, 409);
  assert.equal(selectionErrorStatus('22023').status, 400);
  assert.equal(selectionErrorStatus('XX000').status, 500);
  assert.doesNotMatch(selectionErrorStatus('XX000').message, /sql|postgres|constraint/i);
});

test('the optional Plaid customization is only passed when set to a plain name', () => {
  assert.deepEqual(linkCustomizationParam({}), {});
  assert.deepEqual(linkCustomizationParam({ PLAID_LINK_CUSTOMIZATION_NAME: '  ' }), {});
  assert.deepEqual(linkCustomizationParam({ PLAID_LINK_CUSTOMIZATION_NAME: 'bcb-multiselect' }), { link_customization_name: 'bcb-multiselect' });
  assert.deepEqual(linkCustomizationParam({ PLAID_LINK_CUSTOMIZATION_NAME: 'bad name; drop' }), {});
});

// ---------- wiring guards (the safety properties live in how the pieces are connected) ----------
test('the exchange route adds no account to the books: it stages and holds the connection', () => {
  const ex = read('api/plaid-exchange-public-token.ts');
  assert.doesNotMatch(ex, /from\('bank_accounts'\)\s*\.(upsert|insert)/);
  assert.match(ex, /status: 'pending_selection'/);
  assert.match(ex, /from\('plaid_staged_accounts'\)\.insert/);
  assert.match(ex, /pending: true/);
  // staging happens after the connection row exists and before the customer is told anything
  assert.ok(ex.indexOf("from('plaid_items').insert") < ex.indexOf("from('plaid_staged_accounts').insert"));
  assert.match(ex, /itemRemove/);
});

test('sync only touches active connections and confirmed accounts', () => {
  const tx = read('api/plaid-transactions-sync.ts');
  const bal = read('api/plaid-sync.ts');
  assert.match(tx, /\.eq\('status', 'active'\)/);
  assert.match(tx, /keepConfirmedAccountRows\(planned\.addedRows, confirmed\)/);
  assert.match(tx, /keepConfirmedAccountRows\(planned\.modifiedRows, confirmed\)/);
  assert.match(bal, /\.eq\('status', 'active'\)/);
});

test('the selection route is signed-in only, scoped to the caller, and uses the database functions', () => {
  const r = read('api/plaid-selection.ts');
  assert.match(r, /guard\(req, res, \[RULES\.plaidSelect\]\)/);
  assert.match(r, /\.eq\('user_id', user\.id\)/);
  assert.match(r, /rpc\('confirm_staged_accounts', \{\s*p_user: user\.id/);
  assert.match(r, /\.eq\('status', 'pending_selection'\)/);
  assert.doesNotMatch(r, /req\.body\??\.userId|req\.body\??\.user_id/);
});

test('cancel and cleanup revoke the token at Plaid before deleting our copy, and keep the row if revoking fails', () => {
  const c = read('src/server/pendingCleanup.ts');
  assert.ok(c.indexOf('itemRemove') < c.indexOf("rpc('discard_pending_item'"));
  assert.match(c, /return 'kept'/);
  assert.match(c, /ITEM_NOT_FOUND/);
});

test('the daily cleanup route refuses to run without the cron secret', () => {
  const r = read('api/plaid-cleanup-pending.ts');
  assert.match(r, /if \(!secret \|\| !header\) return false/);
  assert.match(r, /timingSafeEqual/);
  assert.match(r, /status\(401\)/);
  const v = JSON.parse(read('vercel.json'));
  assert.equal(v.crons[0].path, '/api/plaid-cleanup-pending');
});

test('the database functions and staging table are service-role only', () => {
  const m = read('db/migrations/2026-12-11_account_selection.sql');
  assert.match(m, /revoke all on public\.plaid_staged_accounts from public, anon, authenticated/);
  assert.match(m, /revoke all on function public\.confirm_staged_accounts\(uuid, text, text\[\]\) from public, anon, authenticated/);
  assert.match(m, /grant execute on function public\.confirm_staged_accounts\(uuid, text, text\[\]\) to service_role/);
  assert.match(m, /grant execute on function public\.discard_pending_item\(uuid, text\) to service_role/);
  assert.match(m, /enable row level security/);
  assert.doesNotMatch(m, /to authenticated/);
});

test('the dashboard shows the confirmation screen and no longer reloads accounts straight after connecting', () => {
  const d = read('src/app/dashboard.tsx');
  assert.match(d, /<PendingAccountsPrompt reloadKey=\{selectionVersion\} \/>/);
  assert.match(d, /onConnected\?\.\(\)/);
  const comp = read('src/components/PendingAccountsPrompt.tsx');
  assert.match(comp, /initialSelection\(\)/);
  assert.doesNotMatch(comp, /useState<[^>]*>\(\[[^\]]+\]\)/); // no non-empty default selection
});

test('the optional customization name is wired into the link token and documented', () => {
  assert.match(read('api/plaid-create-link-token.ts'), /linkCustomizationParam\(process\.env\)/);
});
