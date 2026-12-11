# Plaid account selection (optional Multi-select) and the BCB confirmation screen

## What protects the customer today (no Plaid setup needed)
Every new bank connection is held as `pending_selection`. The accounts the bank returned are listed on a BCB screen with
nothing preselected. Only the accounts the customer ticks are added; the rest are never added or imported. If the customer
does nothing for 60 minutes, or taps "Don't add any", the connection is revoked at Plaid and deleted (token included).

## Optional: let people pick inside Plaid Link too (Multi select)
Account Select is a Plaid Dashboard setting (it cannot be set through the API). Do this separately for Sandbox and, later, Production.

1. Plaid Dashboard -> Developers -> **Link** -> **Customization** (Customize -> Link).
2. Create a new customization (top-right drop-down -> Create new). Name it exactly: `bcb-multiselect`
   (letters, digits, `-` and `_` only, up to 64 characters).
3. Open its settings (gear icon): **Country = United States only**, **Language = English only**. These must match what the app sends
   (`country_codes: ['US']`, `language: 'en'`) EXACTLY, or Plaid silently ignores the customization.
4. In **Account Select**, choose **Multi select**. (Not "Require all", which is what produces the all-or-nothing screen.)
5. Leave Data Transparency Messaging / Consent settings as they are unless you already use them.
6. Click **Save**, then **Publish**.
7. Vercel -> blue-collar-books -> Settings -> Environment Variables: add `PLAID_LINK_CUSTOMIZATION_NAME` = `bcb-multiselect`
   for the environment you configured (Production for Production), then redeploy.
8. Test in Sandbox: Connect Bank -> choose First Platypus -> you should see a checkbox list of accounts in Link. Then the BCB
   screen still appears and still requires your explicit choice.

Notes
- Some banks use OAuth and do their own account selection; Plaid may skip its own pane there. The BCB screen is the safety net either way.
- Account filters in `/link/token/create` (checking, savings, credit card) are still applied by our server; our server also drops any
  account type a link is not allowed to bring in.
- Remove the env var to go back to Plaid's default behavior. Nothing else changes.

## Required for the automatic cleanup of abandoned connections
- Vercel env var `CRON_SECRET` (any long random string). Vercel Cron sends it as `Authorization: Bearer <CRON_SECRET>` to
  `/api/plaid-cleanup-pending` (daily at 09:17 UTC, configured in `vercel.json`). Without it the route refuses to run.
- Even without the cron, a customer's own expired connections are cleaned up whenever they connect again or open the
  confirmation list. The cron covers customers who never come back.
