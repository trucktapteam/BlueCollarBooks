import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RULES, buildKey, checkAll, clientIp, hit } from '../src/server/rateLimit.ts';

// In-memory stand-in for public.rate_limit_hit (same fixed-window maths).
function fakeRpc(now = () => 1_000_000) {
  const counts = new Map<string, number>();
  const rpc = async (_fn: string, a: Record<string, unknown>) => {
    const windowSeconds = a.p_window_seconds as number;
    const start = Math.floor(now() / windowSeconds) * windowSeconds;
    const key = `${a.p_key}@${start}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const max = a.p_max_hits as number;
    return { data: { allowed: n <= max, remaining: Math.max(max - n, 0), retry_after: n <= max ? 0 : start + windowSeconds - now() }, error: null };
  };
  return { rpc, counts };
}

test('a normal user never trips a limit; the 11th Plaid link token in an hour is refused', async () => {
  const { rpc } = fakeRpc();
  for (let i = 0; i < 10; i++) assert.equal((await hit(rpc, RULES.plaidLinkToken, 'u1')).allowed, true);
  const denied = await hit(rpc, RULES.plaidLinkToken, 'u1');
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfter > 0);
});

test('limits are per subject: one user hitting a limit does not affect another', async () => {
  const { rpc } = fakeRpc();
  for (let i = 0; i < 11; i++) await hit(rpc, RULES.plaidLinkToken, 'u1');
  assert.equal((await hit(rpc, RULES.plaidLinkToken, 'u2')).allowed, true);
});

test('limits are per action: different rules use different keys', () => {
  assert.notEqual(buildKey(RULES.plaidLinkToken, 'u1'), buildKey(RULES.plaidExchange, 'u1'));
});

test('the window resets when the next window starts', async () => {
  let t = 1_000_000;
  const { rpc } = fakeRpc(() => t);
  await hit(rpc, RULES.plaidTxSyncCooldown, 'u1');
  assert.equal((await hit(rpc, RULES.plaidTxSyncCooldown, 'u1')).allowed, false);
  t += 31;
  assert.equal((await hit(rpc, RULES.plaidTxSyncCooldown, 'u1')).allowed, true);
});

test('checkAll stops at the first denial and does not count later rules', async () => {
  const { rpc, counts } = fakeRpc();
  await hit(rpc, RULES.plaidTxSyncCooldown, 'u1'); // use the cooldown
  const denied = await checkAll(rpc, [RULES.plaidTxSyncCooldown, RULES.plaidTxSyncHour], 'u1');
  assert.equal(denied?.rule.name, 'plaid_tx_sync_cooldown');
  const hourKeys = [...counts.keys()].filter((k) => k.startsWith('plaid_tx_sync_hour'));
  assert.equal(hourKeys.length, 0);
});

test('if the limiter itself is down, requests are allowed and flagged (fail open)', async () => {
  const broken = async () => ({ data: null, error: { message: 'db down' } });
  const d = await hit(broken, RULES.plaidExchange, 'u1');
  assert.equal(d.allowed, true);
  assert.equal(d.failedOpen, true);
  const thrown = async () => { throw new Error('network'); };
  assert.equal((await hit(thrown as never, RULES.plaidExchange, 'u1')).failedOpen, true);
});

test('password reset is tightly limited and sign-in failures have an IP limit', () => {
  assert.equal(RULES.passwordResetEmail.max, 3);
  assert.equal(RULES.passwordResetIp.max, 10);
  assert.ok(RULES.authFailIp.max <= 30);
});

test('client IP comes from the first x-forwarded-for hop, never a client-controlled later hop', () => {
  assert.equal(clientIp({ 'x-forwarded-for': '1.2.3.4, 9.9.9.9' }), '1.2.3.4');
  assert.equal(clientIp({ 'x-real-ip': '5.6.7.8' }), '5.6.7.8');
  assert.equal(clientIp({}), 'unknown');
});

// ---- static checks on the route files ----

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const apiDir = join(root, 'api');
const routes = readdirSync(apiDir).filter((f) => f.endsWith('.ts'));

test('every signed-in API route goes through the shared guard (auth + rate limits); none calls getUserFromAuthHeader itself', () => {
  for (const f of routes) {
    const src = readFileSync(join(apiDir, f), 'utf8');
    // stripe-webhook: authenticated by Stripe's signature. request-password-reset: public by nature, limited per email/IP.
    // plaid-cleanup-pending: called by Vercel Cron, authenticated by CRON_SECRET (see tests/account-selection.test.ts).
    if (f === 'stripe-webhook.ts' || f === 'request-password-reset.ts' || f === 'plaid-cleanup-pending.ts') continue;
    assert.ok(src.includes('guard('), `${f} must call guard()`);
    assert.ok(!src.includes('getUserFromAuthHeader'), `${f} must not authenticate by hand`);
  }
});

test('the Stripe webhook verifies the Stripe signature and is not user-authenticated', () => {
  const src = readFileSync(join(apiDir, 'stripe-webhook.ts'), 'utf8');
  assert.ok(/constructEvent/.test(src), 'webhook must verify the Stripe signature');
  assert.ok(!src.includes('guard('));
});

function walk(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out); else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

test('browser code never imports server-only modules (service role key, token crypto, limiter)', () => {
  const clientFiles = walk(join(root, 'src')).filter((p) => !p.replace(/\\/g, '/').includes('/src/server/'));
  for (const p of clientFiles) {
    const src = readFileSync(p, 'utf8');
    assert.ok(!/from ['"][^'"]*\/server\//.test(src) && !/from ['"]@\/server\//.test(src), `${p} imports a server module`);
  }
});

test('no code outside src/server references the service role key', () => {
  const files = [...walk(join(root, 'src')).filter((p) => !p.replace(/\\/g, '/').includes('/src/server/')), ...routes.map((f) => join(apiDir, f))];
  for (const p of files) assert.ok(!readFileSync(p, 'utf8').includes('SERVICE_ROLE'), `${p} mentions the service role key`);
});
