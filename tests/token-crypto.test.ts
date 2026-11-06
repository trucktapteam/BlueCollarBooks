import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decryptToken, encryptToken, readAccessToken, tokenKeyId } from '../src/server/tokenCrypto.ts';

const k = () => randomBytes(32).toString('base64');
const env1 = { PLAID_TOKEN_KEYS: JSON.stringify({ k1: k() }), PLAID_TOKEN_ACTIVE_KEY: 'k1' };
const bind = { userId: 'user-a', itemId: 'item-1' };
const TOKEN = 'access-sandbox-1234abcd-secret';

test('round trip: encrypt then decrypt returns the token; stored form has no plaintext', () => {
  const stored = encryptToken(TOKEN, bind, env1);
  assert.ok(stored.startsWith('v1.k1.'));
  assert.ok(!stored.includes(TOKEN) && !stored.includes('secret'));
  assert.equal(decryptToken(stored, bind, env1), TOKEN);
});

test('every encryption uses a fresh IV (same token encrypts differently)', () => {
  assert.notEqual(encryptToken(TOKEN, bind, env1), encryptToken(TOKEN, bind, env1));
});

test('a ciphertext copied to another user or another item does not decrypt', () => {
  const stored = encryptToken(TOKEN, bind, env1);
  assert.throws(() => decryptToken(stored, { ...bind, userId: 'user-b' }, env1), /could not be decrypted/);
  assert.throws(() => decryptToken(stored, { ...bind, itemId: 'item-2' }, env1), /could not be decrypted/);
});

test('tampering is detected', () => {
  const stored = encryptToken(TOKEN, bind, env1);
  const parts = stored.split('.');
  const body = Buffer.from(parts[3], 'base64url');
  body[0] ^= 1;
  parts[3] = body.toString('base64url');
  assert.throws(() => decryptToken(parts.join('.'), bind, env1), /could not be decrypted/);
});

test('rotation: new writes use the active key, old rows still decrypt while the old key stays in the keyring', () => {
  const old = encryptToken(TOKEN, bind, env1);
  const keys = { ...JSON.parse(env1.PLAID_TOKEN_KEYS), k2: k() };
  const env2 = { PLAID_TOKEN_KEYS: JSON.stringify(keys), PLAID_TOKEN_ACTIVE_KEY: 'k2' };
  assert.equal(tokenKeyId(encryptToken(TOKEN, bind, env2)), 'k2');
  assert.equal(decryptToken(old, bind, env2), TOKEN);
  const retired = { PLAID_TOKEN_KEYS: JSON.stringify({ k2: keys.k2 }), PLAID_TOKEN_ACTIVE_KEY: 'k2' };
  assert.throws(() => decryptToken(old, bind, retired), /no key "k1"/);
});

test('fails closed: no keyring, bad keyring, short key, or unknown active key means no encryption (never plaintext)', () => {
  assert.throws(() => encryptToken(TOKEN, bind, {}), /PLAID_TOKEN_KEYS is not set/);
  assert.throws(() => encryptToken(TOKEN, bind, { PLAID_TOKEN_KEYS: 'nope', PLAID_TOKEN_ACTIVE_KEY: 'k1' }), /not valid JSON/);
  assert.throws(() => encryptToken(TOKEN, bind, { PLAID_TOKEN_KEYS: JSON.stringify({ k1: 'c2hvcnQ=' }), PLAID_TOKEN_ACTIVE_KEY: 'k1' }), /32 bytes/);
  assert.throws(() => encryptToken(TOKEN, bind, { PLAID_TOKEN_KEYS: env1.PLAID_TOKEN_KEYS, PLAID_TOKEN_ACTIVE_KEY: 'zzz' }), /ACTIVE_KEY/);
  assert.throws(() => encryptToken('', bind, env1), /nothing to encrypt/);
});

test('unknown formats are rejected', () => {
  assert.throws(() => decryptToken('v9.k1.aaa.bbb', bind, env1), /unsupported/);
  assert.throws(() => decryptToken('plain-token', bind, env1), /unsupported/);
});

test('dual read: ciphertext wins, legacy plaintext works only until backfilled, nothing at all is an error', () => {
  const enc = encryptToken(TOKEN, bind, env1);
  assert.equal(readAccessToken({ item_id: 'item-1', access_token_enc: enc, access_token: 'old-plain' }, 'user-a', env1), TOKEN);
  assert.equal(readAccessToken({ item_id: 'item-1', access_token: 'old-plain' }, 'user-a', {}), 'old-plain');
  assert.throws(() => readAccessToken({ item_id: 'item-1' }, 'user-a', env1), /no access token/);
});

// ---- static checks across the repo ----
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('new connections store only ciphertext (the exchange route writes access_token_enc, not access_token)', () => {
  const src = read('api/plaid-exchange-public-token.ts');
  assert.ok(src.includes('access_token_enc'));
  assert.ok(src.includes('encryptToken('));
  const insert = src.slice(src.indexOf(".from('plaid_items').insert("));
  const insertBlock = insert.slice(0, insert.indexOf('});'));
  assert.ok(!/\baccess_token\s*:/.test(insertBlock), 'plaintext token must not be inserted');
});

test('routes that call Plaid read the token through readAccessToken and never log it', () => {
  for (const f of ['api/plaid-sync.ts', 'api/plaid-transactions-sync.ts', 'api/plaid-disconnect.ts']) {
    const src = read(f);
    assert.ok(src.includes('readAccessToken('), `${f} must use readAccessToken`);
    assert.ok(!/console\.\w+\([^)]*access_token/.test(src), `${f} must not log tokens`);
  }
});

test('the token crypto module is imported only by server code', () => {
  for (const f of ['src/app/dashboard.tsx']) assert.ok(!read(f).includes('tokenCrypto'));
});
