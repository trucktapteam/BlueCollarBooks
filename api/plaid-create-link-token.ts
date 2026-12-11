import type { VercelRequest, VercelResponse } from '@vercel/node';
import { CountryCode, Products, type LinkTokenAccountFilters } from 'plaid';
import { linkAccountFilters, linkCustomizationParam, parseLinkKind } from '../src/utils/plaidLinkPlan';
import { plaidClient } from '../src/server/plaidAdmin';
import { guard } from '../src/server/guard';
import { RULES } from '../src/server/rateLimit';

// Called by the client (src/app/dashboard.tsx's ConnectBankButtonReady) when
// a signed-in user clicks "Connect Bank". Returns a short-lived link_token
// that initializes Plaid Link in the browser - the actual bank login
// happens entirely inside Plaid's hosted UI, we never see the user's bank
// credentials.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const g = await guard(req, res, [RULES.plaidLinkToken]);
  if (!g.ok) return;
  const user = g.user;

  const kind = parseLinkKind(req.body?.kind);

  try {
    const response = await plaidClient.linkTokenCreate({
      user: { client_user_id: user.id },
      client_name: 'Blue Collar Books',
      // Transactions covers both transaction history and account balances -
      // there's no separate "Balances" product to request up front.
      products: [Products.Transactions],
      country_codes: [CountryCode.Us],
      language: 'en',
      // Without this, Link shows every account type a bank hands back -
      // loans, mortgages, 401(k)s, IRAs. Allow checking/savings and credit
      // cards only. Cards become liability accounts in the books and are never
      // counted as cash. kind 'card' (the "Add a credit card" flow) returns
      // cards ONLY, so a second link to a bank that is already connected can
      // never re-import Checking/Savings under new Plaid account ids.
      account_filters: linkAccountFilters(kind) as LinkTokenAccountFilters,
      // Optional: name of a Link customization created in the Plaid Dashboard (Account Select = Multi select) so
      // customers can pick individual accounts inside Link. Unset = Plaid's default behavior. Whatever Link does,
      // BCB still asks the customer to confirm every account before adding it.
      ...linkCustomizationParam(process.env),
    });

    return res.status(200).json({ linkToken: response.data.link_token });
  } catch (error) {
    console.error('Failed to create Plaid link token', error);
    return res.status(500).json({ error: 'Failed to create link token' });
  }
}
