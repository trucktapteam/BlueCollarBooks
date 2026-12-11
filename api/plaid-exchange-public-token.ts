import type { VercelRequest, VercelResponse } from '@vercel/node';
import { CountryCode } from 'plaid';
import { plaidClient } from '../src/server/plaidAdmin';
import { supabaseAdmin } from '../src/server/supabaseAdmin';
import { guard, auditEvent } from '../src/server/guard';
import { RULES } from '../src/server/rateLimit';
import { encryptToken } from '../src/server/tokenCrypto';
import { generateId } from '../src/utils/id';
import { buildStagedRows, parseLinkKind, pendingExpiry, selectAccountsForLink } from '../src/utils/plaidLinkPlan';
import { cleanupExpiredPending } from '../src/server/pendingCleanup';

// Called by the client once Plaid Link's onSuccess fires with a short-lived public_token. Exchanges it for a
// permanent access_token (stored server-side only, encrypted, in plaid_items - never sent back to the browser).
//
// IMPORTANT: this does NOT add any account to the books. Plaid may return every account at the bank and Link may
// not let the customer pick, so the returned accounts are only STAGED (plaid_staged_accounts) and the connection is
// held as 'pending_selection'. The customer chooses on a BCB confirmation screen (api/plaid-selection.ts) and only
// then are accounts created. A connection nobody confirms is revoked at Plaid and deleted (see pendingCleanup).
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const g = await guard(req, res, [RULES.plaidExchange]);
  if (!g.ok) return;
  const user = g.user;

  const kind = parseLinkKind(req.body?.kind);
  const publicToken = typeof req.body?.publicToken === 'string' ? req.body.publicToken : undefined;
  if (!publicToken) {
    return res.status(400).json({ error: 'Missing publicToken' });
  }

  try {
    // Housekeeping: this customer's own abandoned connections are revoked and removed first.
    await cleanupExpiredPending(user.id).catch((e) => console.error('Pending cleanup failed', e));

    const exchange = await plaidClient.itemPublicTokenExchange({ public_token: publicToken });
    const { access_token: accessToken, item_id: itemId } = exchange.data;

    const accountsResponse = await plaidClient.accountsGet({ access_token: accessToken });
    const { accounts, item } = accountsResponse.data;

    const revoke = async () => {
      try {
        await plaidClient.itemRemove({ access_token: accessToken });
      } catch (removeError) {
        console.error('Failed to revoke Plaid item', removeError);
      }
    };

    // Identity is the Plaid account id. A link kind that is not allowed to bring in an account type never stages it,
    // and an account id we already have is never staged again.
    const { data: knownRows, error: knownError } = await supabaseAdmin
      .from('bank_accounts')
      .select('plaid_account_id')
      .in('plaid_account_id', accounts.map((a) => a.account_id));
    if (knownError) {
      await revoke();
      throw knownError;
    }
    const known = new Set((knownRows ?? []).map((r) => r.plaid_account_id as string));
    const accepted = selectAccountsForLink(kind, accounts, known);
    if (accepted.length === 0) {
      await revoke();
      return res.status(400).json({
        error: kind === 'card' ? 'No new credit card was found on that connection.' : 'No new accounts were found on that connection.',
      });
    }

    let institutionName: string | null = null;
    if (item.institution_id) {
      try {
        const institutionResponse = await plaidClient.institutionsGetById({
          institution_id: item.institution_id,
          country_codes: [CountryCode.Us],
        });
        institutionName = institutionResponse.data.institution.name;
      } catch (institutionError) {
        console.error('Failed to fetch institution name', institutionError);
      }
    }

    // Accounts already tracked at the same bank, so a returned account that looks like one of them can be flagged
    // (never merged, never added).
    const { data: existingAccounts, error: existingError } = await supabaseAdmin
      .from('bank_accounts')
      .select('name, last4, subtype, plaid_item_id')
      .eq('user_id', user.id)
      .not('plaid_item_id', 'is', null);
    if (existingError) {
      await revoke();
      throw existingError;
    }
    const { data: existingItems, error: existingItemsError } = await supabaseAdmin
      .from('plaid_items')
      .select('item_id, institution_id')
      .eq('user_id', user.id)
      .eq('status', 'active');
    if (existingItemsError) {
      await revoke();
      throw existingItemsError;
    }
    const institutionByItem = new Map((existingItems ?? []).map((i) => [i.item_id as string, (i.institution_id as string | null) ?? null]));
    const existing = (existingAccounts ?? [])
      .filter((a) => institutionByItem.has(a.plaid_item_id as string))
      .map((a) => ({
        name: a.name as string,
        last4: (a.last4 as string | null) ?? '',
        subtype: (a.subtype as string | null) ?? null,
        institutionId: institutionByItem.get(a.plaid_item_id as string) ?? null,
      }));

    const { error: itemError } = await supabaseAdmin.from('plaid_items').insert({
      id: generateId(),
      user_id: user.id,
      item_id: itemId,
      // Only ciphertext is stored. Throws (and nothing is saved) if the server key is not configured.
      access_token_enc: encryptToken(accessToken, { userId: user.id, itemId }),
      institution_id: item.institution_id,
      institution_name: institutionName,
      status: 'pending_selection',
      pending_expires_at: pendingExpiry(new Date()).toISOString(),
    });
    if (itemError) {
      await revoke();
      throw itemError;
    }

    const staged = buildStagedRows({
      userId: user.id,
      itemId,
      institutionId: item.institution_id ?? null,
      institutionName,
      accounts: accepted,
      existing,
    });
    const { error: stageError } = await supabaseAdmin.from('plaid_staged_accounts').insert(staged);
    if (stageError) {
      // Could not record the choices: remove the connection rather than leave a token with nothing to confirm.
      await revoke();
      await supabaseAdmin.rpc('discard_pending_item', { p_user: user.id, p_item: itemId });
      throw stageError;
    }

    await auditEvent(user.id, 'bank.connect_pending', 'plaid_items', itemId, { offered: staged.length });
    return res.status(200).json({ pending: true, offered: staged.length });
  } catch (error) {
    console.error('Failed to exchange Plaid public token', error);
    return res.status(500).json({ error: 'Failed to connect bank account' });
  }
}
