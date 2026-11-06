// One-off, run on YOUR machine with the production env loaded (never in the browser, never committed with keys):
//
//   PLAID_TOKEN_KEYS='{"k1":"<base64 32 bytes>"}' PLAID_TOKEN_ACTIVE_KEY=k1 \
//   EXPO_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
//   node --experimental-strip-types scripts/encrypt-plaid-tokens.ts [--rotate] [--dry-run]
//
// Default: encrypts every row that still has a plaintext token (access_token_enc is null), verifies it decrypts
// back to the same value, then writes ciphertext. It does NOT clear the plaintext column: that is the separate,
// reviewed step db/pending/stage_g3_drop_plaintext_token.sql.
// --rotate: re-encrypts rows whose ciphertext uses a non-active key id with the active key (after adding a new key).
// Generate a key:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
import { createClient } from '@supabase/supabase-js';
import { decryptToken, encryptToken, tokenKeyId } from '../src/server/tokenCrypto.ts';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('Set EXPO_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
const rotate = process.argv.includes('--rotate');
const dryRun = process.argv.includes('--dry-run');
const db = createClient(url, key, { auth: { persistSession: false } });

const { data: rows, error } = await db.from('plaid_items').select('id, user_id, item_id, access_token, access_token_enc');
if (error) throw error;

let done = 0, skipped = 0;
for (const row of rows ?? []) {
  const binding = { userId: row.user_id as string, itemId: row.item_id as string };
  let plaintext: string | null = null;
  if (row.access_token_enc && rotate && tokenKeyId(row.access_token_enc) !== process.env.PLAID_TOKEN_ACTIVE_KEY) {
    plaintext = decryptToken(row.access_token_enc, binding);
  } else if (!row.access_token_enc && row.access_token) {
    plaintext = row.access_token;
  }
  if (!plaintext) { skipped++; continue; }
  const enc = encryptToken(plaintext, binding);
  if (decryptToken(enc, binding) !== plaintext) throw new Error(`verification failed for item ${row.item_id}`);
  if (!dryRun) {
    const { error: upErr } = await db.from('plaid_items').update({ access_token_enc: enc }).eq('id', row.id);
    if (upErr) throw upErr;
  }
  done++;
}
console.log(`${dryRun ? '[dry run] ' : ''}encrypted ${done}, skipped ${skipped}`);
