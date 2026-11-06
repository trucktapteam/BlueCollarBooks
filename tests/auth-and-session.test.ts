import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPasswordRules, isPasswordLeaked, validateNewPassword } from '../src/utils/passwordPolicy.ts';
import { IDLE_MS, MAX_SESSION_MS, WARN_MS, evaluateIdle, formatCountdown } from '../src/utils/idleTimer.ts';

const sha1 = async (s: string) => createHash('sha1').update(s).digest('hex').toUpperCase();

// ---- password rules ----
test('passwords under 12 characters, repetitive, or containing the email name are refused', () => {
  assert.equal(checkPasswordRules('short').ok, false);
  assert.equal(checkPasswordRules('aaaaaaaaaaaaaaaa').ok, false);
  assert.equal(checkPasswordRules('thomasrules2026!', 'thomas@example.com').ok, false);
  assert.equal(checkPasswordRules('correct horse battery staple', 'thomas@example.com').ok, true);
  assert.equal(checkPasswordRules('x'.repeat(129)).ok, false);
});

test('leaked-password check sends only the first 5 hash characters and finds a match by suffix', async () => {
  const pw = 'correct horse battery staple';
  const full = await sha1(pw);
  let requested = '';
  const fetchText = async (url: string, init: { headers: Record<string, string> }) => {
    requested = url;
    assert.equal(init.headers['Add-Padding'], 'true');
    return { ok: true, text: async () => `0000000000000000000000000000000000A:0\r\n${full.slice(5)}:42\r\nFFFFF:3` };
  };
  assert.equal(await isPasswordLeaked(pw, { sha1, fetchText }), true);
  assert.equal(requested, `https://api.pwnedpasswords.com/range/${full.slice(0, 5)}`);
  assert.ok(!requested.includes(pw) && !requested.includes(full.slice(5)));
});

test('padding entries (count 0) and non-matches are not treated as leaks', async () => {
  const pw = 'a perfectly fine long passphrase';
  const full = await sha1(pw);
  const fetchText = async () => ({ ok: true, text: async () => `${full.slice(5)}:0\r\nABCDEF:9` });
  assert.equal(await isPasswordLeaked(pw, { sha1, fetchText }), false);
});

test('if the breach service is down the check returns "unknown" and does not block the reset', async () => {
  const down = async () => { throw new Error('offline'); };
  assert.equal(await isPasswordLeaked('whatever password long', { sha1, fetchText: down as never }), null);
  const bad = async () => ({ ok: false, text: async () => '' });
  assert.equal(await isPasswordLeaked('whatever password long', { sha1, fetchText: bad }), null);
  assert.equal((await validateNewPassword('whatever password long', undefined, { sha1, fetchText: down as never })).ok, true);
});

test('a breached password is rejected with a clear reason', async () => {
  const pw = 'this one was in a breach 1234';
  const full = await sha1(pw);
  const fetchText = async () => ({ ok: true, text: async () => `${full.slice(5)}:5000` });
  const verdict = await validateNewPassword(pw, undefined, { sha1, fetchText });
  assert.equal(verdict.ok, false);
  if (!verdict.ok) assert.match(verdict.reason, /data breach/);
});

// ---- idle / session ----
const T0 = 1_000_000_000;
test('activity keeps the session; the warning starts 2 minutes before the 30-minute limit', () => {
  assert.deepEqual(evaluateIdle({ now: T0 + 5 * 60_000, lastActivity: T0, sessionStart: T0 }), { status: 'active' });
  const warn = evaluateIdle({ now: T0 + IDLE_MS - WARN_MS + 1000, lastActivity: T0, sessionStart: T0 });
  assert.equal(warn.status, 'warn');
  if (warn.status === 'warn') assert.ok(warn.msLeft <= WARN_MS && warn.msLeft > 0);
});

test('30 minutes with no activity signs out; any activity resets the clock', () => {
  assert.deepEqual(evaluateIdle({ now: T0 + IDLE_MS, lastActivity: T0, sessionStart: T0 }), { status: 'signout', reason: 'idle' });
  assert.equal(evaluateIdle({ now: T0 + IDLE_MS, lastActivity: T0 + 10 * 60_000, sessionStart: T0 }).status, 'active');
});

test('a 12-hour hard cap applies even to an active user', () => {
  const s = evaluateIdle({ now: T0 + MAX_SESSION_MS, lastActivity: T0 + MAX_SESSION_MS - 1000, sessionStart: T0 });
  assert.deepEqual(s, { status: 'signout', reason: 'max-session' });
});

test('countdown text', () => {
  assert.equal(formatCountdown(125_000), '2:05');
  assert.equal(formatCountdown(-5), '0:00');
});

// ---- wiring ----
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('the idle guard is mounted for the whole app, and reset pages are routable without being bounced', () => {
  const layout = read('src/app/_layout.tsx');
  assert.ok(layout.includes('<IdleGuard />'));
  assert.ok(layout.includes("'/forgot-password'") && layout.includes("'/reset-password'"));
});

test('after a reset the other sessions are signed out, and reset requests go through the rate-limited API', () => {
  const store = read('src/data/authStore.ts');
  assert.ok(store.includes("scope: 'others'"));
  assert.ok(store.includes('/api/request-password-reset'));
  assert.ok(!/resetPasswordForEmail/.test(read('src/app/forgot-password.tsx')), 'browser must not call Supabase reset directly');
});

test('the reset endpoint is neutral (same answer for any email), limited per email and per IP, and never echoes errors', () => {
  const src = read('api/request-password-reset.ts');
  assert.ok(src.includes('RULES.passwordResetEmail') && src.includes('RULES.passwordResetIp'));
  assert.ok(src.includes('NEUTRAL'));
  assert.ok(!/res\.status\(\d+\)\.json\(\{\s*error:\s*error/.test(src));
  assert.ok(!src.includes('listUsers') && !src.includes('getUserByEmail'), 'must not look accounts up');
});
