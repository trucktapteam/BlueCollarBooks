import { plaidClient } from './plaidAdmin';
import { supabaseAdmin } from './supabaseAdmin';
import { readAccessToken } from './tokenCrypto';

// A connection that is waiting for the customer to choose accounts holds an encrypted Plaid token. If it is
// cancelled or abandoned, the token is revoked at Plaid FIRST and only then are our copy and the staged account
// list deleted. If revoking fails for a reason other than "Plaid already has no such connection", our row is kept
// so the next cleanup run can try again; a token is never silently orphaned.
const ALREADY_GONE = new Set(['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN']);

function plaidErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'response' in error) {
    return (error as { response?: { data?: { error_code?: string } } }).response?.data?.error_code;
  }
  return undefined;
}

export type PendingItemRow = { item_id: string; access_token: string | null; access_token_enc: string | null };

export async function revokeAndDiscard(userId: string, item: PendingItemRow): Promise<'discarded' | 'kept'> {
  try {
    await plaidClient.itemRemove({ access_token: readAccessToken(item, userId) });
  } catch (error) {
    const code = plaidErrorCode(error);
    if (!code || !ALREADY_GONE.has(code)) {
      console.error('Could not revoke pending Plaid item; keeping it for a retry', item.item_id, code ?? error);
      return 'kept';
    }
  }
  const { error } = await supabaseAdmin.rpc('discard_pending_item', { p_user: userId, p_item: item.item_id });
  if (error) {
    console.error('Could not delete pending Plaid item', item.item_id, error);
    return 'kept';
  }
  return 'discarded';
}

// Revokes and removes every pending connection whose time ran out (for one user, or for everyone when userId is omitted).
export async function cleanupExpiredPending(userId?: string, now: Date = new Date()): Promise<{ discarded: number; kept: number }> {
  let query = supabaseAdmin
    .from('plaid_items')
    .select('item_id, user_id, access_token, access_token_enc')
    .eq('status', 'pending_selection')
    .lte('pending_expires_at', now.toISOString())
    .limit(100);
  if (userId) query = query.eq('user_id', userId);
  const { data, error } = await query;
  if (error) throw error;

  let discarded = 0;
  let kept = 0;
  for (const row of data ?? []) {
    const outcome = await revokeAndDiscard(row.user_id as string, row as PendingItemRow);
    if (outcome === 'discarded') discarded += 1;
    else kept += 1;
  }
  return { discarded, kept };
}
