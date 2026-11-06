import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Application-level encryption for Plaid access tokens (Stage G3). SERVER ONLY.
//
//  - AES-256-GCM, a fresh random 96-bit IV per encryption.
//  - Stored value: "v1.<kid>.<iv>.<ciphertext+tag>" (base64url parts). Only this ciphertext goes in Supabase.
//  - The key lives in the server environment (Vercel), never in the database and never in the browser:
//      PLAID_TOKEN_KEYS       JSON object { "<kid>": "<base64 of 32 random bytes>", ... }  (keyring)
//      PLAID_TOKEN_ACTIVE_KEY the kid used for new encryptions
//    Old kids stay in the keyring so existing rows keep decrypting during rotation.
//  - AAD binds each ciphertext to "user_id|item_id": a ciphertext copied onto another row will not decrypt.
//  - Fails CLOSED: with no usable key we throw; we never fall back to storing plaintext.

// Accepts process.env (or a test object); only PLAID_TOKEN_KEYS and PLAID_TOKEN_ACTIVE_KEY are read.
export type KeyringEnv = Record<string, string | undefined>;
export type TokenBinding = { userId: string; itemId: string };

const VERSION = 'v1';

function loadKeyring(env: KeyringEnv): Map<string, Buffer> {
  const raw = env.PLAID_TOKEN_KEYS;
  if (!raw) throw new Error('PLAID_TOKEN_KEYS is not set');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('PLAID_TOKEN_KEYS is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('PLAID_TOKEN_KEYS must be a JSON object');
  const ring = new Map<string, Buffer>();
  for (const [kid, b64] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(kid)) throw new Error('invalid key id in PLAID_TOKEN_KEYS');
    const key = typeof b64 === 'string' ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
    if (key.length !== 32) throw new Error(`key "${kid}" must be 32 bytes (base64)`);
    ring.set(kid, key);
  }
  if (ring.size === 0) throw new Error('PLAID_TOKEN_KEYS is empty');
  return ring;
}

const aad = (b: TokenBinding) => Buffer.from(`${b.userId}|${b.itemId}`, 'utf8');

export function encryptToken(plaintext: string, binding: TokenBinding, env: KeyringEnv = process.env): string {
  if (!plaintext) throw new Error('nothing to encrypt');
  const ring = loadKeyring(env);
  const kid = env.PLAID_TOKEN_ACTIVE_KEY;
  const key = kid ? ring.get(kid) : undefined;
  if (!kid || !key) throw new Error('PLAID_TOKEN_ACTIVE_KEY is missing or not in the keyring');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(binding));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return [VERSION, kid, iv.toString('base64url'), body.toString('base64url')].join('.');
}

export function decryptToken(stored: string, binding: TokenBinding, env: KeyringEnv = process.env): string {
  const parts = stored.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('unsupported token format');
  const [, kid, ivB64, bodyB64] = parts;
  const key = loadKeyring(env).get(kid);
  if (!key) throw new Error(`no key "${kid}" in the keyring`);
  const iv = Buffer.from(ivB64, 'base64url');
  const body = Buffer.from(bodyB64, 'base64url');
  if (iv.length !== 12 || body.length < 17) throw new Error('malformed token');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad(binding));
  decipher.setAuthTag(body.subarray(body.length - 16));
  try {
    return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key, wrong user/item binding, or tampering: all look the same on purpose.
    throw new Error('token could not be decrypted');
  }
}

/** Returns the key id a stored value was encrypted with (for rotation reporting). */
export function tokenKeyId(stored: string): string | null {
  const parts = stored.split('.');
  return parts.length === 4 && parts[0] === VERSION ? parts[1] : null;
}

type ItemRow = { user_id?: string; item_id: string; access_token?: string | null; access_token_enc?: string | null };

/**
 * Dual-read used by every route that needs the token: prefer ciphertext, fall back to the legacy plaintext
 * column only while the migration is in flight. Never logs the token.
 */
export function readAccessToken(row: ItemRow, userId: string, env: KeyringEnv = process.env): string {
  if (row.access_token_enc) return decryptToken(row.access_token_enc, { userId, itemId: row.item_id }, env);
  if (row.access_token) return row.access_token;
  throw new Error('no access token stored for this item');
}
