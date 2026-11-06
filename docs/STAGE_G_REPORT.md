# Stage G report: security hardening and launch readiness

Status: implemented and stopped for your review. Signups are still disabled. Plaid is still sandbox. Nothing here is pushed or deployed until you do it.
Commits: `94fd9d4` G1, `089a865` G2, `4ea6970` G3, `ef14aed` G4, `ab0d853` G5+G6, plus the final commit with the trigger fix, this report and test fixes.

## Before you deploy (things only you can do)

1. **Vercel env** (required before the new build can connect a bank): `PLAID_TOKEN_KEYS` = `{"k1":"<base64 32 bytes>"}` and `PLAID_TOKEN_ACTIVE_KEY` = `k1`. Generate the key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Also `SITE_URL=https://www.bluecollarbookspro.com`. Without the key, new bank connections fail closed (nothing is stored); existing plaintext tokens keep working until step 3.
2. **Supabase Auth settings**: add `https://www.bluecollarbookspro.com/reset-password` to the Redirect URLs allow-list (password reset links will not work otherwise), and switch on **Leaked password protection** if your plan offers it (the advisor warning stays until you do).
3. **After deploy**: disconnect and reconnect the sandbox bank (encrypts the token), confirm a sync works, then apply `db/pending/stage_g3_drop_plaintext_token.sql` (it refuses to run if any row is still unencrypted).
4. Smoke test the reset flow: forgot password, email link, new password, other devices signed out.

## 1. Final test results (final files, final schema)

All 23 SQL suites were run from the committed files after the last migration (`stage_g1b_audit_skip_deleted_users`). A subagent pasted each file verbatim and returned this table; I reviewed it.

| Suite | Checks |
|---|---|
| tenant_isolation 39, ledger_core 43, ledger_posting 39, invoice_save 12, invoice_posting 21, payments 49, ar_views 14, transfers 42, card_payments 30, owner_events 51, loans_assets 98, equipment_funding 84, stage_e_workflows 109, plaid_feed 40, bank_review 97, reconciliation 16, money_activity 11 | Stage A to F suites, all pass |
| security_privileges (extended) | 23 groups |
| audit_log (new) | 15 |
| rate_limits (new) | 13 |
| earlier_transactions (new) | 12 |
| payment_allocation (new) | 18 |
| relink_bank_account (new) | 22 |
| **SQL total** | **23 of 23 files, 898 checks and groups, 0 fail** |

Node: `npm test` is 54 pass, 0 fail (rate limiter, route guards, token crypto, password policy, idle timer, allocation checks, wiring checks). `tsc` shows only typed-route errors (`/transactions`, `/move-money`, `/forgot-password`), which regenerate on build. ESLint, Metro, the UI and email delivery cannot run in my sandbox.

Things the runs caught and I fixed: (a) the audit trigger tried to log rows while a whole user was being deleted (7 older suites failed one check); fixed in `stage_g1b`. (b) `CREATE OR REPLACE VIEW` silently removed `security_invoker` from `bank_feed` for a few minutes during G5; I restored it immediately, all 11 views are verified `security_invoker=true`, and `security_privileges` now fails if any view or table loses that protection or RLS.

## 2. Authentication and password reset

- New `/forgot-password` and `/reset-password` screens, plus a "Forgot your password?" link on sign-in.
- The browser asks our own `POST /api/request-password-reset`, not Supabase directly, so it can be rate limited. The answer is always the same neutral message, whether or not the email has an account; it never looks accounts up.
- The emailed link signs the person in temporarily; the new password goes through a policy (12+ characters, not repetitive, not containing the email name) and a leaked-password check, then **all other sessions are signed out**.
- Leaked-password check: Have I Been Pwned range API (only the first 5 characters of the hash leave the device). If that service is down the check is skipped (the reset still works). This covers resets only; the Supabase-side switch (step 2 above) covers everything else.
- Sign-in itself still goes browser to Supabase, which has its own built-in throttling. I did not add a custom lockout.

## 3. Session and inactivity

30 minutes of no activity signs out, with a 2-minute warning banner and a "Stay signed in" button. Activity is clicks, typing, scroll and touch in any open tab. A 12-hour absolute cap applies even to an active person. Reloading resumes the same clocks (closing the tab for an hour then reopening signs you out). Signing out clears the cached business data from the page. This is web only (today's only target).

## 4. Rate limits and where they are enforced

Server side, in Postgres (`rate_limit_hit`, service-role only, fixed windows), applied through one shared guard to every signed-in API route:

| Action | Limit |
|---|---|
| Per-IP backstop, every route | 120 per minute |
| Bad or missing token | 30 per minute per IP |
| Plaid link token / bank connect / disconnect | 10 per hour per user each |
| Bank transaction sync / balance refresh | 1 per 30 s (answers "nothing new" instead of an error) and 40 per hour |
| Stripe checkout / portal | 10 per hour per user |
| Password reset | 3 per email per hour (hashed), 10 per IP per hour |

Stripe's webhook is not limited (Stripe signature is its authentication). Workflow functions are not rate limited. If the limiter itself is down, requests are allowed and it is logged (fail open). Not covered: Supabase sign-in and signup (they bypass our server; rely on Supabase's limits plus a CAPTCHA before signups open).

## 5. Plaid token encryption

Application-level AES-256-GCM, server only (`src/server/tokenCrypto.ts`). Stored value `v1.<keyid>.<iv>.<ciphertext+tag>` in `plaid_items.access_token_enc`; the key lives only in Vercel env; each ciphertext is bound to its user and item (a copied value will not decrypt). Rotation: add a new key to the keyring, make it active, run `scripts/encrypt-plaid-tokens.ts --rotate`. Missing or bad key means no encryption and no storage (never a plaintext fallback). No Vault (it would not protect against the one realistic leak, the shared server environment).

Verified: round trip, fresh IV each time, tamper and wrong-user/item detection, rotation, fail-closed, dual read, new connections write only ciphertext, no route logs a token, nothing client-side imports the crypto module or references the service-role key. **Not yet done:** the existing sandbox token is still plaintext and the plaintext column is not dropped. That needs your env key first (steps 1 and 3 above). I could not run the backfill myself because I do not hold the production key.

## 6. Audit logging

`audit_log` records who (actor), what (table, action, row id), when, and for updates only the names of changed fields, never values. Row triggers on expenses, invoices, payments and applications, refunds, transfers, owner transactions, loans, loan payments, fixed assets, bank matches and journal entries; plus server events (bank connect, disconnect, sync counts) and explicit events (put in review, account relink). Append-only even for the table owner; users read only their own; Plaid tokens, passwords and payloads are never written. SECURITY DEFINER workflow architecture is unchanged (no concrete flaw found).

## 7. Category and system-account name collision

Already fixed in Stage E1 and re-verified (stage_e_workflows suite passes, 109 checks). Not added: refusing to rename a bank account to a category name; renames of connected accounts are not an app feature today.

## 8. Plaid reconnect and history continuity

Confirmed the problem on the live app (reconnect created duplicate books accounts and double-counted $300 on the balance sheet). Fixed: after a reconnect the dashboard asks "Is this the same account as before?" for each earlier, unlinked account with history of the same type. Yes re-attaches the earlier account (history untouched, empty duplicate removed, audited); No keeps them separate. Overlap with events already recorded is caught by the existing match-first rule (tested: no double count). It is refused, never merged, once the new connection already has entries. **Your live sandbox data is in that state** (new accounts have entries, old ones are unlinked), so the prompt will not offer it there; for a clean demonstration, reset sandbox data. Still required before production: re-check against a real bank, and Plaid update mode for "needs reauth" (the dashboard still tells people to disconnect and reconnect).

## 9. Remaining Supabase advisor items

Security advisor now: 42 warnings "signed-in users can execute SECURITY DEFINER function" (all intended workflow API, each scoped to `auth.uid()`), 2 INFO "RLS enabled, no policy" (`plaid_items` and `rate_limits`, deliberate: server only), and 1 WARN leaked password protection off (your switch).

## 10. Known remaining gaps (accounting, security, UX, launch)

Accounting:
- Allocating a payment later works only for payments that have a customer.
- An invoice typed with a customer name that is not a saved customer has no customer link, so the bank feed's "Who paid?" has no one to pick. Needs saved-customer-only or auto-create on save. Not done (it changes invoice entry).
- Reports use "today" in the browser's timezone; sandbox transactions dated "tomorrow" show $0 until that date.
- Excluded (ignored) bank rows leave a visible reconciliation difference by design; earlier-than-start rows are hidden from review but still appear in the Earlier list.
- Multi-currency, sales tax, payroll/1099 and depreciation remain out of scope.

Security:
- Plaintext Plaid token still in the database until step 3; leaked-password protection for non-reset sign-ups is your Supabase switch.
- No CAPTCHA yet (needed before signups open); no email-verification or MFA work.
- Idle timeout is client-side (a stolen refresh token is not stopped by it); Supabase server-side session limits would be the stronger control if your plan supports them.
- The audit log has no screen to view it yet.

UX and launch:
- Invoice amount box slightly overflows its card; the older invoice screens were not redesigned.
- The reset email wording and sender are Supabase defaults.
- Production Plaid, live Stripe, and enabling signups are untouched, as instructed.
