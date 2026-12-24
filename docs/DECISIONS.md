# Blue Collar Books: decisions register

Part of the resume set: `docs/PROJECT_STATUS.md`, `docs/AGENT_RULES.md`, this file. It records WHAT HAS BEEN DECIDED and what has NOT, with a pointer to the authoritative source. A decision not listed under "Approved or established" is not decided; ask the owner, do not assume. Last updated 2026-12-23.

"Approved" means the owner approved it in the project conversation or accepted the work that implements it. "Established" means it is built, tested and accepted, so it behaves as a decision even where no separate approval sentence is recorded here. Proposals and open questions are in section 3.

## 1. Approved or established

### 1.1 Product
* Plain language only for the customer: no accounting jargon on screens or messages; accounting detail lives underneath. (Standing project rule.)
* BCB is a bookkeeping tool for small blue-collar businesses; it must be correct on both cash and accrual bases and in A/R before real company data enters it. The real LFR company's data must not enter BCB until the owner says so.
* Standing release constraints, until the owner lifts them one by one: public signups OFF, Plaid in SANDBOX, Stripe in TEST mode.
* Scope fence: no Command Center, document intelligence, Ask Your Books, depreciation, payroll, multi-currency, advanced tax, MFA, audit-log UI or other future features unless the owner asks.

### 1.2 Accounting (source: `docs/ACCOUNTING_AUDIT_AND_PLAN.md`, stage reports)
* **Reporting basis (owner decision, clarified 2026-12-23): CASH-basis reporting is the DEFAULT, with accrual reporting available as an option.** Internally the ledger is accrual-based (income and A/R recognized when an invoice is sent); the default view an owner sees follows cash. This decision says nothing about the unapplied-payment, advance, credit, overpayment or refund-of-credit policies, which are UNRESOLVED (section 3) and must not be inferred from it.
* The ledger is the single source of truth; dashboards, reports, A/R and cash are views of it. Money is integer cents; ids are stable text/uuid; dates are ISO.
* Posted ledger lines are immutable. Corrections are new reversing entries that point back at the original. Editing a posted item shows the user "edited"; behind the scenes it is a reversal plus a new entry.
* All posting happens inside Postgres functions, one transaction per business event. The browser never inserts ledger rows directly.
* Source documents (invoice, expense, payment, bank transaction) remain and each points to its journal entry.
* No "Undeposited Funds" account. A payment names the real account it was deposited to; a bank-feed deposit is MATCHED to it and never posted again. A manual expense must name a real source account ("Paid from"); no fake holding account, no guessing.
* A user category that collides with a system account name must never be silently skipped or misrouted (carried requirement; must be fixed and tested before categories are touched or signups reopen).
* Interest income is recorded as income (Dr bank / Cr Interest Income); loans, owner draws, owner contributions and opening balances post as in `docs/ACCEPTANCE_BASELINE.md`.
* Vendor refunds (money back from a vendor) post as Dr bank / Cr the expense category, as their own refund record; Undo posts a separate reversing entry and keeps the original (acceptance tests 10 to 12).

### 1.3 Customer refunds (Phase 1 design, ACCEPTED; sources: migration header, `docs/CUSTOMER_REFUNDS_STATUS.md`)
* A customer refund is REAL MONEY OUT to a customer. It is not an expense and not a vendor refund. Voiding the original payment is NOT a substitute for returning money (a void is a bookkeeping correction).
* Two kinds: **overpayment** (Dr Accounts Receivable, Cr bank: returns an unapplied credit) and **sales** (Dr Sales Refunds & Adjustments, Cr bank: price adjustment, return or cancellation of a fully PAID invoice).
* Refunds are never edited: void and record again. A void reverses the entry dated like the original. A refund cannot exceed what the payment or invoice allows.
* The refund contra account is a system account identified ONLY by `system_key = 'sales_refunds'`, never by name. A user-created account with the reserved name is left untouched and the system account gets the first free fallback name.
* Payment and invoice edits that would change refunded money are blocked while active refunds exist; refunds are paid only from a cash or bank asset account.
* Concurrency: refund writes use one fixed lock order (payment advisory lock, payments row, invoice advisory locks sorted by id, then the rest) and require READ COMMITTED; deferred checks re-validate from committed data.
* Allocation history (`payment_application_history`) is append-only and protected (including TRUNCATE) and is kept, not deleted, by a rollback. Re-applying after a rollback is supported and must reproduce the same fingerprint.
* A rollback is allowed only while no customer refund has ever been recorded; after the first refund, fix forward.
* Phases 1, 2 and 3 are ONE coordinated production release; Phase 1 is never deployed on its own.
* First-release limitations are accepted but must be re-reviewed before launch: PRELAUNCH item 33 (a to g).
* Migration refusals are by design: the migration refuses an applied or partial Phase 1 state and any retained audit structure that is not exactly what it would create.

### 1.4 Architecture and security
* Authentication through Supabase Auth; Stripe checkout and webhook with signature verification; Plaid tokens stay server-side (`plaid_items` has RLS with no client policy).
* Row level security everywhere; security-sensitive functions have explicit privileges (`security_privileges.sql` is the guard).
* Plaid account selection: new connections are held pending, offered accounts are staged, lookalikes of existing accounts are disabled, cancellation and expiry clean up fully (`docs/PLAID_ACCOUNT_SELECT.md`).
* Adding an account to an already-connected bank uses a separate card-only Plaid link; Plaid update mode is the longer-term alternative (PRELAUNCH item 3).
* `db/pending/stage_g3_drop_plaintext_token.sql` must NOT be applied until the old Tartan item's plaintext token is dealt with.
* The repository cannot rebuild production alone (maintenance issue M1). `db/baseline/reconstructed_2026-12-13/` is a schema-only reconstruction with a 765-entry fingerprint and is the base of the local test environment.

### 1.5 Testing and process
* A free local PostgreSQL 17 test database with a stand-in authentication schema is the ONLY place database changes are tested before production. Every stage runs from a reset database, verifies host, database name and environment marker first, and writes numbered logs to `local-test-results/`.
* Assertions are never weakened, skipped or bypassed to pass. Evidence comes before any proposed test correction; each failure is investigated individually; no correction without owner approval; each test stage needs its own approval; the AI stops for review after every report.
* Live acceptance tests run in production on the SANDBOX user only, approved first, through the normal customer workflow, with a recorded baseline afterwards (`docs/ACCEPTANCE_BASELINE.md`).
* A production rollback of Phase 1 requires the maintenance procedure in PRELAUNCH item 34; the rollback script's own checks (lock timeout, quiet-session check) are supplementary safeguards only.

## 2. Approved decisions that carry conditions
* The rollback's final quiet-session check and its documented residual window (microseconds) are ACCEPTED as a supplementary safeguard only, on the condition that the production maintenance procedure exists and is verified.
* The diagnostic scenario B3 is accepted as evidence of safe failure and atomic recovery only, never as evidence that concurrent production rollback is safe.
* The Phase 1 files are frozen (see `docs/PROJECT_STATUS.md` section 5).

## 3. Unresolved proposals and open questions (NOT decided; do not implement)
| Topic | State | Source |
|---|---|---|
| Confirmation of the cash-basis default with the owner's tax preparer | The default itself is DECIDED (section 1.2); only the tax preparer's confirmation remains an open check | `docs/ACCOUNTING_AUDIT_AND_PLAN.md` section 9 |
| **UNRESOLVED accounting policies (not approved by any other decision, including the cash-basis default):** treatment of unapplied customer payments, advance payments, customer credits and overpayments, credit notes, and the refunds of each (how each is recorded, reported on both bases, shown in A/R and statements, and refunded). Phase 1 only provides the mechanics for refunding an overpayment or a paid sale; it does not settle these policies. Requires an owner accounting review before launch | Open | PRELAUNCH 13, 32, 33(b) |
| Refunds against partially paid or unpaid invoices; price change or cancellation of a partly paid invoice | Not supported; decision needed before launch | PRELAUNCH 33(a) |
| Sales tax in refunds; refunds paid from a credit card account | Not supported; decision needed | PRELAUNCH 33(c), 33(d) |
| Backdated corrections in closed or reconciled periods; refunds use original entry dates | Design requirement, not implemented | PRELAUNCH 30, 33(e) |
| Standalone refund void versus its bank match | Unverified behavior | PRELAUNCH 29 |
| Vendor refund link to the original purchase; vendor refunds shown as negative expenses; expense CSV export | Required/unverified, not built | PRELAUNCH 20, 24, 25 |
| Plaid sandbox card payments arrive with positive amounts (sign convention) | Decide before production Plaid | PRELAUNCH 8 |
| Equipment purchases matched from the bank feed; name-mismatch warning on matching | Not built | PRELAUNCH 12, 14 |
| Forward-migration guard that would close the rollback quiet-check window | Proposed, DEFERRED, NOT approved | rollback plan sections 13, 14 |
| Production maintenance procedure for a Phase 1 rollback | REQUIRED, not written | PRELAUNCH 34 |
| Whether the Supabase-managed `auth` schema permits the lock the rollback takes; whether the production rollback role can see other sessions | Unverified | PRELAUNCH 34, closeout report |
| Watchdog failure-path test | Pending or a written decision not to | `docs/CUSTOMER_REFUNDS_STATUS.md` |
| Signup abuse protection (CAPTCHA) before public signup; React #418 hydration source | Open | PRELAUNCH 2, 5 |
| Phase 2 design (net revenue, statements, A/R, status) and Phase 3 screens | Not started; needs the owner's approval to begin | `docs/PROJECT_STATUS.md` |
| Production deployment of any customer refund phase | NOT approved | `docs/PROJECT_STATUS.md` |
