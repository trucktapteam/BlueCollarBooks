import type { VercelRequest, VercelResponse } from '@vercel/node';
import { supabaseAdmin } from '../src/server/supabaseAdmin';
import { guard, auditEvent } from '../src/server/guard';
import { RULES } from '../src/server/rateLimit';
import { cleanupExpiredPending, revokeAndDiscard } from '../src/server/pendingCleanup';
import { isPendingExpired, selectionErrorStatus } from '../src/utils/plaidLinkPlan';

// The BCB confirmation step for new bank connections. One route, three actions, all scoped to the signed-in user:
//   list    - the accounts a connection offered (nothing is preselected on the screen)
//   confirm - add ONLY the accounts the customer chose (the database re-checks every id)
//   cancel  - add nothing; revoke the connection at Plaid and delete it
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const g = await guard(req, res, [RULES.plaidSelect]);
  if (!g.ok) return;
  const user = g.user;

  const action = req.body?.action;
  const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId : undefined;

  try {
    if (action === 'list') {
      await cleanupExpiredPending(user.id).catch((e) => console.error('Pending cleanup failed', e));
      const { data: items, error } = await supabaseAdmin
        .from('plaid_items')
        .select('item_id, institution_name, pending_expires_at')
        .eq('user_id', user.id)
        .eq('status', 'pending_selection');
      if (error) throw error;
      const live = (items ?? []).filter((i) => !isPendingExpired(i.pending_expires_at as string, new Date()));
      if (live.length === 0) return res.status(200).json({ items: [] });

      const { data: staged, error: stagedError } = await supabaseAdmin
        .from('plaid_staged_accounts')
        .select('item_id, plaid_account_id, name, last4, subtype, balance_cents, blocked_reason')
        .eq('user_id', user.id)
        .in('item_id', live.map((i) => i.item_id as string))
        .order('name', { ascending: true });
      if (stagedError) throw stagedError;

      return res.status(200).json({
        items: live.map((i) => ({
          itemId: i.item_id,
          institutionName: i.institution_name,
          expiresAt: i.pending_expires_at,
          accounts: (staged ?? [])
            .filter((s) => s.item_id === i.item_id)
            .map((s) => ({
              plaidAccountId: s.plaid_account_id,
              name: s.name,
              last4: s.last4,
              subtype: s.subtype,
              balanceCents: Number(s.balance_cents),
              blockedReason: s.blocked_reason,
            })),
        })),
      });
    }

    if (!itemId) return res.status(400).json({ error: 'Missing itemId' });

    if (action === 'confirm') {
      const ids = Array.isArray(req.body?.plaidAccountIds) ? (req.body.plaidAccountIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      if (ids.length === 0) return res.status(400).json({ error: 'Choose at least one account.' });
      const { data, error } = await supabaseAdmin.rpc('confirm_staged_accounts', {
        p_user: user.id,
        p_item: itemId,
        p_plaid_account_ids: ids,
      });
      if (error) {
        const mapped = selectionErrorStatus((error as { code?: string }).code);
        return res.status(mapped.status).json({ error: mapped.message });
      }
      await auditEvent(user.id, 'bank.connect', 'plaid_items', itemId, { accounts: (data as { confirmed?: number })?.confirmed ?? ids.length });
      return res.status(200).json({ confirmed: (data as { confirmed?: number })?.confirmed ?? ids.length });
    }

    if (action === 'cancel') {
      const { data: item, error } = await supabaseAdmin
        .from('plaid_items')
        .select('item_id, access_token, access_token_enc')
        .eq('item_id', itemId)
        .eq('user_id', user.id)
        .eq('status', 'pending_selection')
        .maybeSingle();
      if (error) throw error;
      if (!item) return res.status(404).json({ error: 'Bank connection not found' });
      const outcome = await revokeAndDiscard(user.id, item);
      if (outcome === 'kept') {
        // Revoking failed; the row stays (it expires and is retried by cleanup). Nothing was added to the books.
        return res.status(202).json({ cancelled: true, cleanupPending: true });
      }
      await auditEvent(user.id, 'bank.connect_cancelled', 'plaid_items', itemId);
      return res.status(200).json({ cancelled: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (error) {
    console.error('Account selection failed', error);
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
