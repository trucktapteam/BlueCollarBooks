-- Customer refunds, PHASE 1 (database foundation). DO NOT APPLY ON ITS OWN.
-- Phases 1-3 (this migration, reporting/status changes, and the screens) ship as ONE coordinated release.
-- Until Phase 2 exists, ar_reconciliation_as_of() will report a difference after an overpayment refund and
-- invoice_balances / payment_balances / report_profit_and_loss do not know about refunds (see docs/CUSTOMER_REFUNDS_PHASE1.md).
--
-- A customer refund is REAL MONEY OUT to a customer. It is not an expense and not a vendor refund (table refunds).
--   overpayment: Dr Accounts Receivable   / Cr <bank account>   (returns an unapplied customer credit)
--   sales:       Dr Sales Refunds & Adjustments / Cr <bank account>   (price adjustment, return, cancellation of a PAID invoice)
-- Refunds are never edited; undo (void) and record again. Voiding reverses the entry (dated like the original).
--
-- Lock order used by EVERY write path that can change a payment, its applications, or its refunds:
--   (1) payment advisory lock  hashtextextended(user|'payment-apps'|payment_id, 2)   [same key apply_payment_to_invoices already used]
--   (2) payments row lock (select ... for update)
--   (3) invoice advisory locks hashtextextended(user|'invoice-apps'|invoice_id, 2), sorted by invoice id
--   (4) everything else (journal entries, bank_matches, ...)
-- Deferred commit-time checks take the same locks in the same order and re-validate from committed data (READ COMMITTED).
--
-- Prior definitions of every replaced function/view are in db/rollback/2026-12-13_customer_refunds_phase1_rollback.sql.
-- RE-APPLYING after a rollback is supported: the rollback keeps payment_application_history (with its append-only protection) and
-- payment_applications.valid_from, and this migration accepts them only if they are exactly what it would create (see section 3).

-- 0. Pre-flight. A user-created account that already uses the reserved name is NOT an error: it is never modified, and the
-- system account (system_key 'sales_refunds') is provisioned lazily under a fallback name (see seed_chart_of_accounts below).
do $preflight$
declare n int; found text; hist boolean; vf boolean; digest text := 'none';
begin
  select count(*) into n from public.accounts where lower(btrim(name)) like 'sales refunds & adjustments%' and system_key is distinct from 'sales_refunds';
  if n > 0 then raise notice 'pre-flight: % existing account(s) already use the reserved name; they are left untouched', n; end if;

  -- Already applied: stop.
  if to_regclass('public.customer_refunds') is not null then
    raise exception 'pre-flight: customer refunds are already applied (public.customer_refunds exists); nothing was changed';
  end if;

  -- Any other Phase 1 object means a partial or unknown state. Refuse rather than guess. (payment_application_history,
  -- payment_applications.valid_from, _tg_history_append_only and its trigger are the structures a rollback deliberately RETAINS; they are
  -- verified in section 3 and are not listed here.)
  select string_agg(x, ', ' order by x) into found from (
    select 'function ' || p.proname as x from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
         'record_customer_refund',
         'void_customer_refund',
         '_write_customer_refund',
         '_void_customer_refund',
         '_sync_customer_refund_posting',
         '_check_customer_refund',
         '_check_customer_refund_payment',
         '_check_invoice_refunds_locked',
         '_check_invoice_refunds',
         '_payment_refund_restriction',
         '_customer_refund_debit_account',
         '_validate_refund_account',
         '_require_read_committed',
         '_lock_invoice_apps',
         '_lock_payment',
         '_tg_customer_refund_guard',
         'customer_refunds_block_delete_when_posted',
         '_tg_customer_refund_check',
         '_tg_payment_refund_guard',
         '_tg_payment_refund_check',
         '_tg_app_refund_guard',
         '_tg_app_history',
         '_tg_app_refund_check',
         '_tg_invoice_refund_guard',
         '_tg_invoice_refund_check')
    union all
    select 'trigger ' || t.tgname || ' on ' || c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgname in ('payments_0_refund_guard', 'payments_0_refund_check', 'payment_applications_0_guard', 'payment_applications_1_history', 'payment_applications_0_refund_check', 'invoices_0_refund_guard', 'invoices_0_refund_check')
    union all
    select 'column bank_matches.customer_refund_id' where exists (select 1 from pg_attribute where attrelid = 'public.bank_matches'::regclass and attname = 'customer_refund_id' and not attisdropped)
    union all
    select 'journal source type customer_refund' where exists (select 1 from pg_constraint where conrelid = 'public.journal_entries'::regclass and conname = 'journal_entries_source_type_check' and pg_get_constraintdef(oid) like '%customer_refund%')
    union all
    select 'account with system key sales_refunds' where exists (select 1 from public.accounts where system_key = 'sales_refunds')
  ) s;
  if found is not null then raise exception 'pre-flight: unexpected partial Phase 1 state (%); nothing was changed', found; end if;

  -- The two retained audit structures exist together or not at all.
  hist := to_regclass('public.payment_application_history') is not null;
  vf := exists (select 1 from pg_attribute where attrelid = 'public.payment_applications'::regclass and attname = 'valid_from' and not attisdropped);
  if hist <> vf then
    raise exception 'pre-flight: only one of the retained audit structures exists (payment_application_history: %, payment_applications.valid_from: %); nothing was changed', hist, vf;
  end if;

  -- Fingerprint of the retained history rows, checked again at the very end of this migration: history is never deleted, rewritten or duplicated here.
  -- (dynamic SQL on purpose: PL/pgSQL resolves table names when it plans a statement, so a static reference would fail on a fresh install where the table does not exist yet)
  if hist then
    execute 'select count(*) || '':'' || coalesce(md5(string_agg(h::text, ''|'' order by h.id)), ''empty'') from public.payment_application_history h' into digest;
  end if;
  perform set_config('bcb.phase1_history_digest', digest, true);
end $preflight$;

-- 1. Chart of accounts: Sales Refunds & Adjustments (income-type contra account), provisioned lazily by seed_chart_of_accounts
create or replace function public._category_name_reserved(p_user uuid, p_name text)
 returns boolean language sql stable security definer set search_path to 'public','pg_temp' as $$
  select lower(btrim(p_name)) in ('accounts receivable', 'equipment', 'owner contributions', 'owner draws', 'opening balance equity',
                                  'income', 'interest income', 'interest expense', 'uncategorized expense', 'sales refunds & adjustments')
      or lower(btrim(p_name)) like 'loan - %'
      or exists (select 1 from public.accounts a where a.user_id = p_user and lower(a.name) = lower(btrim(p_name)) and a.type <> 'expense')
$$;

-- Idempotent and concurrency-safe: the per-user advisory lock serializes seeding, accounts_user_system_key_unique and
-- accounts_user_name_unique make a duplicate impossible, and "on conflict do nothing" never touches an existing row.
create or replace function public.seed_chart_of_accounts(p_user uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended('coa:' || p_user::text, 0));

  insert into public.accounts (user_id, name, type, system_key) values
    (p_user, 'Accounts Receivable',          'asset',     'accounts_receivable'),
    (p_user, 'Equipment',                    'asset',     'equipment'),
    (p_user, 'Owner Contributions',          'equity',    'owner_contributions'),
    (p_user, 'Owner Draws',                  'equity',    'owner_draws'),
    (p_user, 'Opening Balance Equity',       'equity',    'opening_balance_equity'),
    (p_user, 'Income',                       'income',    'income'),
    (p_user, 'Interest Income',              'income',    'interest_income'),
    (p_user, 'Interest Expense',             'expense',   'interest_expense'),
    (p_user, 'Uncategorized Expense',        'expense',   'uncategorized_expense')
  on conflict do nothing;

  -- The refund contra account is identified ONLY by system_key = 'sales_refunds', never by name. If a user-created account
  -- already uses the name, that account is left exactly as it is (not renamed, retyped, re-keyed or used for postings) and the
  -- system account is created under the first free fallback name, so provisioning can neither hijack nor silently fail.
  if not exists (select 1 from public.accounts where user_id = p_user and system_key = 'sales_refunds') then
    declare nm text; n int := 0;
    begin
      loop
        nm := case n when 0 then 'Sales Refunds & Adjustments' when 1 then 'Sales Refunds & Adjustments (system)' else 'Sales Refunds & Adjustments (system ' || n || ')' end;
        exit when not exists (select 1 from public.accounts where user_id = p_user and lower(name) = lower(nm));
        n := n + 1;
        if n > 50 then raise exception 'could not provision the Sales Refunds & Adjustments account' using errcode = '23505'; end if;
      end loop;
      insert into public.accounts (user_id, name, type, system_key) values (p_user, nm, 'income', 'sales_refunds');
    end;
  end if;

  insert into public.accounts (user_id, name, type)
  select p_user, btrim(c.name), 'expense'
  from public.expense_categories c
  where c.user_id = p_user and length(btrim(c.name)) > 0
  on conflict do nothing;

  insert into public.accounts (user_id, name, type, bank_account_id)
  select p_user,
         case when exists (select 1 from public.accounts x where x.user_id = p_user and lower(x.name) = lower(
                 b.name || case when coalesce(b.last4,'') <> '' then ' (' || b.last4 || ')' else '' end))
              then b.name || ' (' || substr(b.id, 1, 6) || ')'
              else b.name || case when coalesce(b.last4,'') <> '' then ' (' || b.last4 || ')' else '' end end,
         case when lower(coalesce(b.subtype,'')) in ('credit card','credit') then 'liability' else 'asset' end,
         b.id
  from public.bank_accounts b
  where b.user_id = p_user
    and not exists (select 1 from public.accounts a where a.bank_account_id = b.id)
  on conflict do nothing;
end $function$;

-- 2. Ledger source type
alter table public.journal_entries drop constraint journal_entries_source_type_check;
alter table public.journal_entries add constraint journal_entries_source_type_check check (source_type = any (array[
  'invoice','payment','expense','bank_transaction','transfer','loan','loan_payment','owner_draw','owner_contribution',
  'equipment','opening_balance','refund','interest','customer_refund','manual']));

-- 3. Tables ---------------------------------------------------------------------------------------------------------
-- Customer refunds. Ownership is carried by composite (id, user_id) foreign keys, as everywhere else.
-- The customer is derived from the payment (never stored twice).
create table public.customer_refunds (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  payment_id uuid not null,
  invoice_id text,
  kind text not null check (kind in ('overpayment', 'sales')),
  refund_date date not null check (refund_date between date '2000-01-01' and date '2100-12-31'),
  amount_cents bigint not null check (amount_cents > 0),
  account_id uuid not null,
  notes text,
  voided_at timestamptz,
  created_at timestamptz not null default now(),
  constraint customer_refunds_id_user_unique unique (id, user_id),
  constraint customer_refunds_payment_fkey foreign key (payment_id, user_id) references public.payments (id, user_id),
  constraint customer_refunds_invoice_fkey foreign key (invoice_id, user_id) references public.invoices (id, user_id),
  constraint customer_refunds_account_fkey foreign key (account_id, user_id) references public.accounts (id, user_id),
  constraint customer_refunds_kind_invoice check ((kind = 'sales') = (invoice_id is not null))
);
alter table public.customer_refunds enable row level security;
create policy customer_refunds_select_own on public.customer_refunds for select using (auth.uid() = user_id);
revoke all on public.customer_refunds from public, anon, authenticated;
grant select on public.customer_refunds to authenticated;
create index customer_refunds_user_idx on public.customer_refunds (user_id);
create index customer_refunds_payment_live_idx on public.customer_refunds (payment_id) where voided_at is null;
create index customer_refunds_invoice_live_idx on public.customer_refunds (invoice_id) where voided_at is null and invoice_id is not null;

-- Append-only history of payment allocations that ended (deleted) or changed (modified).
-- No foreign keys to payments/invoices on purpose: history must outlive anything it describes. Ownership = user_id.
--
-- RETAINED STRUCTURES. The rollback script deliberately keeps this table (with its policy, grants, indexes and append-only trigger), the
-- functions _tg_history_append_only() and _tg_history_no_truncate() (row-level update/delete guard and statement-level TRUNCATE guard) and the column payment_applications.valid_from. Re-applying this migration therefore ACCEPTS them, but
-- only if they are exactly what this migration creates (checked below against a scratch copy built from the same definition); anything else
-- stops the migration. Rows are never touched.

-- Guard functions. If a retained copy of either exists it must be the expected one (md5 of its source, CR characters ignored).
do $history_fn_check$
begin
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = '_tg_history_append_only') then
    if not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '_tg_history_append_only'
                      and pg_get_function_identity_arguments(p.oid) = '' and p.prorettype = 'trigger'::regtype and p.prosecdef
                      and md5(replace(p.prosrc, E'\r', '')) = '2395d4ab3e3f3ff61b2ac491801d2bc9') then
      raise exception 'pre-flight: the retained function _tg_history_append_only() is not the expected one; not reusing it';
    end if;
  end if;
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = '_tg_history_no_truncate') then
    if not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '_tg_history_no_truncate'
                      and pg_get_function_identity_arguments(p.oid) = '' and p.prorettype = 'trigger'::regtype and p.prosecdef
                      and md5(replace(p.prosrc, E'\r', '')) = 'fd1db0a50f9e13a108d64148952d621f') then
      raise exception 'pre-flight: the retained function _tg_history_no_truncate() is not the expected one; not reusing it';
    end if;
  end if;
end $history_fn_check$;

create or replace function public._tg_history_append_only()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return case when tg_op = 'DELETE' then old else new end; end if;
  raise exception 'payment application history is append-only' using errcode = '23514';
end $function$;
create or replace function public._tg_history_no_truncate()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  raise exception 'payment application history cannot be truncated' using errcode = '23514';
end $function$;
-- (if either function body above is ever edited, update its md5 in the retained-function check just above)

do $history$
declare
  t constant text := 'payment_application_history';
  x constant text := 'payment_application_history__expected';   -- scratch copy, dropped again before this block ends
  -- table, row security, policy, grants, indexes and triggers: %1 table, %2 policy, %3 and %4 indexes, %5 row trigger, %6 truncate trigger
  ddl constant text := $ddl$
    create table public.%1$I (
      id bigint generated always as identity primary key,
      user_id uuid not null references auth.users(id) on delete cascade,
      application_id uuid not null,
      payment_id uuid not null,
      invoice_id text not null,
      amount_cents bigint not null,
      new_amount_cents bigint,
      application_created_at timestamptz not null,
      valid_from timestamptz not null,
      ended_at timestamptz not null default now(),
      end_event text not null check (end_event in ('deleted', 'modified')),
      end_reason text not null,
      ended_by uuid,
      payment_date date
    );
    alter table public.%1$I enable row level security;
    create policy %2$I on public.%1$I for select using (auth.uid() = user_id);
    revoke all on public.%1$I from public, anon, authenticated;
    grant select on public.%1$I to authenticated;
    -- no role has any need to truncate, reference or add triggers to the audit history (service_role holds these through default privileges)
    revoke truncate, references, trigger on public.%1$I from public, anon, authenticated, service_role;
    create index %3$I on public.%1$I (user_id, payment_id);
    create index %4$I on public.%1$I (user_id, invoice_id);
    create trigger %5$I before update or delete on public.%1$I for each row execute function public._tg_history_append_only();
    create trigger %6$I before truncate on public.%1$I for each statement execute function public._tg_history_no_truncate();
  $ddl$;
  r text; sig text; sig_real text; sig_expected text;
begin
  if to_regclass('public.' || t) is null then
    execute format(ddl, t, t || '_select_own', t || '_user_payment_idx', t || '_invoice_idx', t || '_append_only', t || '_no_truncate');
    return;
  end if;

  -- A history table already exists (retained by a rollback): build the expected one under a scratch name and compare everything that matters.
  execute format(ddl, x, x || '_select_own', x || '_user_payment_idx', x || '_invoice_idx', x || '_append_only', x || '_no_truncate');
  foreach r in array array[t, x] loop
    select concat_ws('#',
      (select string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.attidentity::text || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), ''), ',' order by a.attnum)
         from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = ('public.' || quote_ident(r))::regclass and a.attnum > 0 and not a.attisdropped),
      (select string_agg(o.contype::text || ':' || pg_get_constraintdef(o.oid), ',' order by o.contype::text, pg_get_constraintdef(o.oid))
         from pg_constraint o where o.conrelid = ('public.' || quote_ident(r))::regclass),
      (select string_agg(replace(pg_get_indexdef(i.indexrelid), r, 'T'), ',' order by replace(pg_get_indexdef(i.indexrelid), r, 'T'))
         from pg_index i where i.indrelid = ('public.' || quote_ident(r))::regclass),
      (select c.relrowsecurity::text || c.relforcerowsecurity::text || coalesce(c.relacl::text, '') from pg_class c where c.oid = ('public.' || quote_ident(r))::regclass),
      (select string_agg(replace(p.policyname, r, 'T') || '|' || p.cmd || '|' || p.permissive || '|' || array_to_string(p.roles, ',') || '|' || coalesce(p.qual, '') || '|' || coalesce(p.with_check, ''), ',' order by p.policyname)
         from pg_policies p where p.schemaname = 'public' and p.tablename = r),
      (select string_agg(replace(pg_get_triggerdef(tg.oid), r, 'T') || ':' || tg.tgenabled::text, ',' order by replace(pg_get_triggerdef(tg.oid), r, 'T'))
         from pg_trigger tg where tg.tgrelid = ('public.' || quote_ident(r))::regclass and not tg.tgisinternal)
    ) into sig;
    if r = t then sig_real := sig; else sig_expected := sig; end if;
  end loop;
  if sig_real is distinct from sig_expected then
    raise exception 'pre-flight: the retained public.payment_application_history is not what this migration creates (columns, constraints, indexes, row security, policy, privileges or trigger differ); not reusing it. retained: %  expected: %', sig_real, sig_expected;
  end if;
  execute format('drop table public.%I', x);
end $history$;

-- valid_from: when the amount currently in force became effective. NULL on rows that predate this migration (= created_at).
-- A retained column must be exactly timestamptz, nullable, default now(); existing values are never changed.
do $valid_from$
begin
  if exists (select 1 from pg_attribute where attrelid = 'public.payment_applications'::regclass and attname = 'valid_from' and not attisdropped) then
    if not exists (select 1 from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                    where a.attrelid = 'public.payment_applications'::regclass and a.attname = 'valid_from' and not a.attisdropped
                      and format_type(a.atttypid, a.atttypmod) = 'timestamp with time zone' and not a.attnotnull and a.attidentity = '' and a.attgenerated = ''
                      and pg_get_expr(d.adbin, d.adrelid) = 'now()') then
      raise exception 'pre-flight: the retained payment_applications.valid_from is not timestamptz, nullable, default now(); not reusing it';
    end if;
  else
    alter table public.payment_applications add column valid_from timestamptz;
    alter table public.payment_applications alter column valid_from set default now();
  end if;
end $valid_from$;

-- 4. Locking helpers (internal) -----------------------------------------------------------------------------------
create or replace function public._lock_payment(p_user uuid, p_payment uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || '|payment-apps|' || p_payment::text, 2));
end $function$;

create or replace function public._lock_invoice_apps(p_user uuid, p_invoice text)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || '|invoice-apps|' || p_invoice, 2));
end $function$;

create or replace function public._require_read_committed()
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  -- the locking strategy depends on every statement taking a fresh snapshot after a lock wait
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'customer refunds must run at the default (read committed) transaction isolation level' using errcode = '55000';
  end if;
end $function$;

-- 5. Eligibility, restrictions, caps --------------------------------------------------------------------------------
-- A refund can only be paid out of an active, non-system ASSET account that is a bank/cash account IN BCB: its
-- accounts.bank_account_id points at one of the user's bank_accounts rows. That row does NOT need a Plaid connection
-- (plaid_item_id / plaid_account_id are nullable), so manually maintained checking and savings accounts qualify, as do
-- disconnected ones. Its subtype must be unset (manual) or a depository/cash subtype; loan, mortgage, investment, brokerage
-- and similar subtypes are refused. Receivables, equipment and other non-bank assets, every liability (cards, loans),
-- inactive accounts and other users' accounts are refused.
create or replace function public._validate_refund_account(p_user uuid, p_account uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare a public.accounts;
begin
  select * into a from public.accounts where id = p_account and user_id = p_user;
  if not found or a.type <> 'asset' or a.system_key is not null or not a.is_active or a.bank_account_id is null
     or not exists (select 1 from public.bank_accounts b where b.id = a.bank_account_id and b.user_id = p_user
                     and (nullif(btrim(coalesce(b.subtype, '')), '') is null
                          or lower(b.subtype) in ('checking', 'savings', 'cash management', 'money market', 'cd', 'paypal', 'prepaid', 'cash', 'hsa', 'ebt'))) then
    raise exception 'choose the bank or cash account the money was paid from' using errcode = '23514';
  end if;
end $function$;

create or replace function public._customer_refund_debit_account(p_user uuid, p_kind text)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare d uuid;
begin
  select id into d from public.accounts
   where user_id = p_user and type = case when p_kind = 'overpayment' then 'asset' else 'income' end
     and system_key = case when p_kind = 'overpayment' then 'accounts_receivable' else 'sales_refunds' end;
  if d is null then raise exception 'the % account is missing', case when p_kind = 'overpayment' then 'Accounts Receivable' else 'Sales Refunds & Adjustments' end using errcode = 'P0002'; end if;
  return d;
end $function$;

-- Text when a payment may not be changed financially, else NULL.
create or replace function public._payment_refund_restriction(p_user uuid, p_payment uuid)
 returns text language sql stable security definer set search_path to 'public','pg_temp' as $$
  select case
    when exists (select 1 from public.customer_refunds r where r.user_id = p_user and r.payment_id = p_payment and r.voided_at is null)
      then 'This payment has money returned against it. Undo that refund first to change or cancel this payment.'
    when exists (select 1 from public.payment_applications a join public.customer_refunds r on r.user_id = a.user_id and r.invoice_id = a.invoice_id and r.voided_at is null
                  where a.user_id = p_user and a.payment_id = p_payment)
      then 'An invoice this payment was applied to has a refund. Undo that refund first to change or cancel this payment.'
  end
$$;

-- Invoice-level invariant for invoices that carry sales refunds. Callers hold the locks (see _check_invoice_refunds_locked).
create or replace function public._check_invoice_refunds(p_invoice text)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare inv public.invoices; s bigint; ap bigint;
begin
  select * into inv from public.invoices where id = p_invoice;
  if not found then return; end if;
  select coalesce(sum(r.amount_cents), 0) into s from public.customer_refunds r where r.invoice_id = inv.id and r.voided_at is null;
  if s = 0 then return; end if;
  if inv.status = 'Draft' or public._active_entry(inv.user_id, 'invoice', inv.id) is null then
    raise exception 'invoice % has a refund, so it must stay sent (posted); undo the refund first', inv.invoice_number using errcode = '23514';
  end if;
  select coalesce(sum(a.amount_cents), 0) into ap from public.payment_applications a where a.invoice_id = inv.id;
  if ap < inv.amount then
    raise exception 'invoice % has a refund, so it must stay fully paid; undo the refund first', inv.invoice_number using errcode = '23514';
  end if;
  if s > inv.amount then
    raise exception 'refunds on invoice % (%) exceed its amount (%)', inv.invoice_number, s, inv.amount using errcode = '23514';
  end if;
end $function$;

create or replace function public._check_invoice_refunds_locked(p_invoice text)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare inv public.invoices; r record;
begin
  select * into inv from public.invoices where id = p_invoice;
  if not found then return; end if;
  for r in select distinct cr.payment_id from public.customer_refunds cr where cr.invoice_id = inv.id and cr.voided_at is null order by 1 loop
    perform public._lock_payment(inv.user_id, r.payment_id);
  end loop;
  perform public._lock_invoice_apps(inv.user_id, inv.id);
  perform public._check_invoice_refunds(inv.id);
end $function$;

-- Payment-level caps and consistency. Takes the payment lock, then the invoice locks (sorted), then recomputes from committed data.
--   overpayment refunds  <= payment amount - applied
--   sales refunds per invoice <= amount this payment applied to that invoice
--   all refunds <= payment amount; no refund dated before the payment; a voided payment has no live refunds
-- (A payment with refunds cannot be edited financially, so there is no "minimum payment amount" arithmetic.)
create or replace function public._check_customer_refund_payment(p_payment uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare p public.payments; o bigint; tot bigint; applied bigint; r record;
begin
  select * into p from public.payments where id = p_payment;
  if not found then return; end if;
  perform public._lock_payment(p.user_id, p.id);
  for r in select distinct cr.invoice_id from public.customer_refunds cr where cr.payment_id = p.id and cr.invoice_id is not null and cr.voided_at is null order by 1 loop
    perform public._lock_invoice_apps(p.user_id, r.invoice_id);
  end loop;
  select * into p from public.payments where id = p_payment;   -- re-read after the locks

  select coalesce(sum(cr.amount_cents) filter (where cr.kind = 'overpayment'), 0), coalesce(sum(cr.amount_cents), 0) into o, tot
    from public.customer_refunds cr where cr.payment_id = p.id and cr.voided_at is null;
  if tot = 0 then return; end if;

  if p.voided_at is not null then raise exception 'a voided payment cannot have refunds' using errcode = '23514'; end if;
  if exists (select 1 from public.customer_refunds cr where cr.payment_id = p.id and cr.voided_at is null and cr.refund_date < p.payment_date) then
    raise exception 'a refund cannot be dated before the payment it returns' using errcode = '23514';
  end if;
  select coalesce(sum(a.amount_cents), 0) into applied from public.payment_applications a where a.payment_id = p.id;
  if o > p.amount_cents - applied then
    raise exception 'overpayment refunds (%) exceed the unapplied part of the payment (%)', o, p.amount_cents - applied using errcode = '23514';
  end if;
  if tot > p.amount_cents then
    raise exception 'refunds (%) exceed the payment amount (%)', tot, p.amount_cents using errcode = '23514';
  end if;
  for r in select s.invoice_id, s.sold, coalesce(a.amount_cents, 0) as app
             from (select cr.invoice_id, sum(cr.amount_cents) as sold from public.customer_refunds cr
                    where cr.payment_id = p.id and cr.kind = 'sales' and cr.voided_at is null group by cr.invoice_id) s
             left join public.payment_applications a on a.payment_id = p.id and a.invoice_id = s.invoice_id loop
    if r.sold > r.app then
      raise exception 'refunds on invoice % (%) exceed what this payment paid toward it (%)', r.invoice_id, r.sold, r.app using errcode = '23514';
    end if;
    perform public._check_invoice_refunds(r.invoice_id);
  end loop;
end $function$;

-- 6. Posting ------------------------------------------------------------------------------------------------------
create or replace function public._sync_customer_refund_posting(p_user uuid, p_id uuid)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare r public.customer_refunds; an text; cust text; da uuid;
begin
  select * into r from public.customer_refunds where id = p_id and user_id = p_user;
  if not found then raise exception 'refund not found' using errcode = 'P0002'; end if;
  select name into an from public.accounts where id = r.account_id;
  select c.name into cust from public.payments p join public.customers c on c.id = p.customer_id and c.user_id = p.user_id where p.id = r.payment_id and p.user_id = p_user;
  da := public._customer_refund_debit_account(p_user, r.kind);
  return public._sync_event(p_user, 'customer_refund', r.id::text, r.voided_at is null, r.refund_date,
    case when r.kind = 'overpayment' then 'Overpayment returned to ' else 'Sales refund or adjustment returned to ' end || coalesce(cust, 'a customer') || ' (' || an || ')',
    jsonb_build_object(da::text, r.amount_cents), jsonb_build_object(r.account_id::text, r.amount_cents));
end $function$;

create or replace function public._check_customer_refund(p_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare r public.customer_refunds;
begin
  select * into r from public.customer_refunds where id = p_id;
  if not found then return; end if;
  perform public._check_event(r.user_id, 'customer_refund', r.id::text, r.voided_at is null, r.refund_date,
    jsonb_build_object(public._customer_refund_debit_account(r.user_id, r.kind)::text, r.amount_cents), jsonb_build_object(r.account_id::text, r.amount_cents));
end $function$;

-- Create a refund atomically: lock, validate, insert, post, re-check. Any failure rolls back everything the caller's transaction did.
create or replace function public._write_customer_refund(p_user uuid, p_payment uuid, p_invoice text, p_date date, p_amount bigint, p_account uuid, p_notes text)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare p public.payments; inv public.invoices; v_kind text; applied bigint; done bigint; app bigint; rid uuid;
begin
  perform public._require_read_committed();
  if p_amount is null or p_amount <= 0 then raise exception 'amount must be greater than zero' using errcode = '23514'; end if;
  if p_date is null then raise exception 'a date is required' using errcode = '23514'; end if;

  perform public._lock_payment(p_user, p_payment);                                        -- (1)
  select * into p from public.payments where id = p_payment and user_id = p_user for update;   -- (2)
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then raise exception 'this payment was voided' using errcode = '23514'; end if;
  if p_date < p.payment_date then raise exception 'The refund date cannot be before the payment date.' using errcode = '23514'; end if;
  if p_date > current_date then raise exception 'The refund date cannot be in the future.' using errcode = '23514'; end if;
  perform public._validate_refund_account(p_user, p_account);
  select coalesce(sum(a.amount_cents), 0) into applied from public.payment_applications a where a.payment_id = p.id;

  if p_invoice is null then
    v_kind := 'overpayment';
    select coalesce(sum(cr.amount_cents), 0) into done from public.customer_refunds cr where cr.payment_id = p.id and cr.kind = 'overpayment' and cr.voided_at is null;
    if p_amount > p.amount_cents - applied - done then
      raise exception 'You can return at most % of this payment (the part not applied to an invoice).', p.amount_cents - applied - done using errcode = '23514';
    end if;
  else
    v_kind := 'sales';
    perform public._lock_invoice_apps(p_user, p_invoice);                                  -- (3)
    select * into inv from public.invoices where id = p_invoice and user_id = p_user;
    if not found then raise exception 'invoice not found' using errcode = 'P0002'; end if;
    if inv.status = 'Draft' or public._active_entry(p_user, 'invoice', inv.id) is null then
      raise exception 'invoice % has not been sent (posted), so it cannot be refunded', inv.invoice_number using errcode = '23514';
    end if;
    select a.amount_cents into app from public.payment_applications a where a.payment_id = p.id and a.invoice_id = inv.id;
    if not found then raise exception 'This payment was not applied to that invoice.' using errcode = '23514'; end if;
    if (select coalesce(sum(a.amount_cents), 0) from public.payment_applications a where a.invoice_id = inv.id) < inv.amount then
      raise exception 'Refunds need a fully paid invoice. This one still has a balance owing.' using errcode = '23514';
    end if;
    select coalesce(sum(cr.amount_cents), 0) into done from public.customer_refunds cr
      where cr.payment_id = p.id and cr.invoice_id = inv.id and cr.voided_at is null;
    if p_amount > app - done then
      raise exception 'You can return at most % of what this payment paid toward invoice #%.', app - done, inv.invoice_number using errcode = '23514';
    end if;
  end if;

  insert into public.customer_refunds (user_id, payment_id, invoice_id, kind, refund_date, amount_cents, account_id, notes)
  values (p_user, p.id, p_invoice, v_kind, p_date, p_amount, p_account, nullif(btrim(coalesce(p_notes, '')), ''))
  returning id into rid;
  perform public._sync_customer_refund_posting(p_user, rid);
  perform public._check_customer_refund_payment(p.id);
  return rid;
end $function$;

create or replace function public._void_customer_refund(p_user uuid, p_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare r public.customer_refunds;
begin
  perform public._require_read_committed();
  select * into r from public.customer_refunds where id = p_id and user_id = p_user;
  if not found then raise exception 'refund not found' using errcode = 'P0002'; end if;
  perform public._lock_payment(p_user, r.payment_id);
  select * into r from public.customer_refunds where id = p_id and user_id = p_user for update;
  if r.voided_at is not null then return; end if;
  update public.customer_refunds set voided_at = now() where id = r.id;
  perform public._sync_customer_refund_posting(p_user, r.id);
end $function$;

-- Public API (the only entry points besides the Bank Feed functions below)
create or replace function public.record_customer_refund(p_payment_id uuid, p_invoice_id text, p_refund_date date, p_amount_cents bigint, p_account_id uuid, p_notes text default null)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid();
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public.seed_chart_of_accounts(u);
  return public._write_customer_refund(u, p_payment_id, p_invoice_id, p_refund_date, p_amount_cents, p_account_id, p_notes);
end $function$;

create or replace function public.void_customer_refund(p_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid();
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public._void_customer_refund(u, p_id);
end $function$;

-- 7. Triggers: guards (immediate), commit-time checks (deferred), audit, history ----------------------------------------
-- customer_refunds
create or replace function public._tg_customer_refund_guard()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return new; end if;
  if (new.user_id, new.payment_id, new.invoice_id, new.kind, new.refund_date, new.amount_cents, new.account_id, new.notes, new.created_at)
     is distinct from (old.user_id, old.payment_id, old.invoice_id, old.kind, old.refund_date, old.amount_cents, old.account_id, old.notes, old.created_at) then
    raise exception 'a refund cannot be edited; undo it and record it again' using errcode = '23514';
  end if;
  if old.voided_at is not null and new.voided_at is distinct from old.voided_at then
    raise exception 'a voided refund cannot be restored; record it again' using errcode = '23514';
  end if;
  return new;
end $function$;

create or replace function public.customer_refunds_block_delete_when_posted()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if exists (select 1 from auth.users u where u.id = old.user_id) and public._active_entry(old.user_id, 'customer_refund', old.id::text) is not null then
    raise exception 'a refund is posted to the books; undo it instead of deleting' using errcode = '23503';
  end if;
  return old;
end $function$;

create or replace function public._tg_customer_refund_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare pid uuid; r public.customer_refunds;
begin
  select * into r from public.customer_refunds cr where cr.id = new.id;   -- judge the CURRENT row at commit
  if not found then return null; end if;
  pid := r.payment_id;
  -- a direct insert (any role) must still name an eligible bank/cash account of the same user
  if tg_op = 'INSERT' and r.voided_at is null then perform public._validate_refund_account(r.user_id, r.account_id); end if;
  perform public._check_customer_refund_payment(pid);   -- payment lock first, then invoice locks
  perform public._check_customer_refund(new.id);
  return null;
end $function$;

create trigger audit_row after insert or delete or update on public.customer_refunds for each row execute function public._tg_audit_row();
create trigger customer_refunds_0_guard before update on public.customer_refunds for each row execute function public._tg_customer_refund_guard();
create trigger customer_refunds_block_delete_when_posted before delete on public.customer_refunds for each row execute function public.customer_refunds_block_delete_when_posted();
create constraint trigger customer_refunds_check after insert or update on public.customer_refunds deferrable initially deferred for each row execute function public._tg_customer_refund_check();
create constraint trigger customer_refunds_match_check after update on public.customer_refunds deferrable initially deferred for each row execute function public._tg_revalidate_matches('customer_refund_id');

-- payments: no financial edit/void while refunds are active (notes, reference and method stay editable)
create or replace function public._tg_payment_refund_guard()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare msg text;
begin
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return new; end if;
  if (new.amount_cents, new.payment_date, new.deposit_account_id, new.voided_at) is distinct from (old.amount_cents, old.payment_date, old.deposit_account_id, old.voided_at)
     or (new.customer_id is distinct from old.customer_id and new.customer_id is not null) then
    msg := public._payment_refund_restriction(old.user_id, old.id);
    if msg is not null then raise exception '%', msg using errcode = '23514'; end if;
  end if;
  return new;
end $function$;

create or replace function public._tg_payment_refund_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin perform public._check_customer_refund_payment(new.id); return null; end $function$;

create trigger payments_0_refund_guard before update on public.payments for each row execute function public._tg_payment_refund_guard();
create constraint trigger payments_0_refund_check after update on public.payments deferrable initially deferred for each row execute function public._tg_payment_refund_check();

-- payment_applications: no insert/update/delete while the payment (or an invoice it paid) has an active refund;
-- every delete and every update is recorded in payment_application_history first.
create or replace function public._tg_app_refund_guard()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare msg text; uid uuid; pid uuid;
begin
  if tg_op = 'DELETE' then uid := old.user_id; pid := old.payment_id; else uid := new.user_id; pid := new.payment_id; end if;
  if not exists (select 1 from auth.users u where u.id = uid) then return case when tg_op = 'DELETE' then old else new end; end if;
  msg := public._payment_refund_restriction(uid, pid);
  if msg is not null then raise exception '%', msg using errcode = '23514'; end if;
  return case when tg_op = 'DELETE' then old else new end;
end $function$;

create or replace function public._tg_app_history()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare reason text := coalesce(nullif(current_setting('bcb.app_change_reason', true), ''), 'changed');
begin
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return case when tg_op = 'DELETE' then old else new end; end if;
  if tg_op = 'UPDATE' then
    if (new.id, new.user_id, new.payment_id, new.invoice_id, new.created_at) is distinct from (old.id, old.user_id, old.payment_id, old.invoice_id, old.created_at) then
      raise exception 'an allocation cannot be moved to another payment or invoice; delete it and add a new one' using errcode = '23514';
    end if;
    if new.amount_cents = old.amount_cents then return new; end if;   -- nothing financial changed, nothing to record
  end if;
  insert into public.payment_application_history
    (user_id, application_id, payment_id, invoice_id, amount_cents, new_amount_cents, application_created_at, valid_from, ended_at, end_event, end_reason, ended_by, payment_date)
  values (old.user_id, old.id, old.payment_id, old.invoice_id, old.amount_cents, case when tg_op = 'UPDATE' then new.amount_cents end,
          old.created_at, coalesce(old.valid_from, old.created_at), now(), case when tg_op = 'DELETE' then 'deleted' else 'modified' end, reason, (select auth.uid()),
          (select p.payment_date from public.payments p where p.id = old.payment_id));
  if tg_op = 'UPDATE' then new.valid_from := now(); return new; end if;
  return old;
end $function$;

create or replace function public._tg_app_refund_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare pid uuid; iid text;
begin
  if tg_op = 'DELETE' then pid := old.payment_id; iid := old.invoice_id; else pid := new.payment_id; iid := new.invoice_id; end if;
  perform public._check_customer_refund_payment(pid);
  perform public._check_invoice_refunds_locked(iid);
  return null;
end $function$;

-- (_tg_history_append_only is defined with the history table in section 3; it is retained by a rollback.)

create trigger payment_applications_0_guard before insert or update or delete on public.payment_applications for each row execute function public._tg_app_refund_guard();
create trigger payment_applications_1_history before update or delete on public.payment_applications for each row execute function public._tg_app_history();
create constraint trigger payment_applications_0_refund_check after insert or update or delete on public.payment_applications deferrable initially deferred for each row execute function public._tg_app_refund_check();
-- (the append-only trigger on payment_application_history is created with the table in section 3)

-- invoices: no financial edit / return to Draft while a sales refund is active (terms, PO, notes stay editable)
create or replace function public._tg_invoice_refund_guard()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return new; end if;
  if (new.amount is distinct from old.amount) or (new.invoice_date is distinct from old.invoice_date)
     or (new.customer_id is distinct from old.customer_id and new.customer_id is not null)
     or (new.status = 'Draft' and old.status is distinct from 'Draft') then
    if exists (select 1 from public.customer_refunds r where r.user_id = old.user_id and r.invoice_id = old.id and r.voided_at is null) then
      raise exception 'This invoice has money returned against it. Undo that refund first to change or cancel it.' using errcode = '23514';
    end if;
  end if;
  return new;
end $function$;

create or replace function public._tg_invoice_refund_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin perform public._check_invoice_refunds_locked(new.id); return null; end $function$;

create trigger invoices_0_refund_guard before update on public.invoices for each row execute function public._tg_invoice_refund_guard();
create constraint trigger invoices_0_refund_check after update of amount, status, customer_id, invoice_date on public.invoices deferrable initially deferred for each row execute function public._tg_invoice_refund_check();

-- ledger entries of this kind are re-checked at commit like every other source type
create or replace function public._tg_entry_source_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if new.source_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return null; end if;
  case new.source_type
    when 'payment'            then perform public._check_payment(new.source_id::uuid);
    when 'transfer'           then perform public._check_transfer(new.source_id::uuid);
    when 'owner_draw'         then perform public._check_owner_txn(new.source_id::uuid);
    when 'owner_contribution' then perform public._check_owner_txn(new.source_id::uuid);
    when 'loan'               then perform public._check_loan(new.source_id::uuid);
    when 'loan_payment'       then perform public._check_loan_payment(new.source_id::uuid);
    when 'equipment'          then perform public._check_fixed_asset(new.source_id::uuid);
    when 'refund'             then perform public._check_refund(new.source_id::uuid);
    when 'interest'           then perform public._check_interest(new.source_id::uuid);
    when 'customer_refund'    then perform public._check_customer_refund(new.source_id::uuid);
    else null;
  end case;
  return null;
end $function$;

-- 8. Payment write paths: consistent lock order, change reasons, friendly restrictions ----------------------------------
-- Applications are now updated in place only when they differ: unchanged allocations keep their original created_at/valid_from,
-- a changed amount is an UPDATE (recorded as 'modified'), a dropped allocation is a DELETE (recorded as 'deleted').
create or replace function public._set_payment_applications(p_user uuid, p_payment uuid, p_apps jsonb)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare p public.payments; a jsonb; inv public.invoices; total bigint := 0; amt bigint; other bigint; ids text[]; all_ids text[]; cur public.payment_applications; reason text;
begin
  select * into p from public.payments where id = p_payment and user_id = p_user;
  if jsonb_typeof(coalesce(p_apps, '[]'::jsonb)) <> 'array' then raise exception 'applications must be an array' using errcode = '22023'; end if;
  ids := array(select distinct x->>'invoice_id' from jsonb_array_elements(coalesce(p_apps, '[]'::jsonb)) x order by 1);
  if coalesce(array_length(ids, 1), 0) <> jsonb_array_length(coalesce(p_apps, '[]'::jsonb)) then
    raise exception 'an invoice can appear only once per payment' using errcode = '23505';
  end if;
  -- (1) payment lock, then (3) invoice locks for every invoice this payment is or will be applied to, in a stable order
  perform public._lock_payment(p_user, p.id);
  all_ids := array(select distinct i from unnest(ids || array(select pa.invoice_id from public.payment_applications pa where pa.payment_id = p.id)) i order by 1);
  perform public._lock_invoice_apps(p_user, i) from unnest(all_ids) i;
  reason := coalesce(nullif(current_setting('bcb.app_change_reason', true), ''), 'reallocated');
  perform set_config('bcb.app_change_reason', reason, true);

  delete from public.payment_applications where payment_id = p.id and user_id = p_user and invoice_id <> all(ids);
  for a in select * from jsonb_array_elements(coalesce(p_apps, '[]'::jsonb)) loop
    amt := (a->>'amount_cents')::bigint;
    if amt is null or amt <= 0 then raise exception 'each application needs an amount greater than zero' using errcode = '23514'; end if;
    select * into inv from public.invoices where id = a->>'invoice_id' and user_id = p_user;
    if not found then raise exception 'invoice not found' using errcode = 'P0002'; end if;
    if public._active_entry(p_user, 'invoice', inv.id) is null then
      raise exception 'invoice % has not been sent (posted) yet, so it cannot receive a payment', inv.invoice_number using errcode = '23514';
    end if;
    if p.customer_id is not null and inv.customer_id is distinct from p.customer_id then
      raise exception 'invoice % belongs to a different customer than this payment', inv.invoice_number using errcode = '23514';
    end if;
    select coalesce(sum(pa.amount_cents), 0) into other from public.payment_applications pa where pa.invoice_id = inv.id and pa.payment_id <> p.id;
    if other + amt > inv.amount then
      raise exception 'applying % to invoice % would exceed its remaining balance (%)', amt, inv.invoice_number, inv.amount - other using errcode = '23514';
    end if;
    total := total + amt;
    if total > p.amount_cents then raise exception 'applications exceed the payment amount' using errcode = '23514'; end if;
    select * into cur from public.payment_applications pa where pa.payment_id = p.id and pa.invoice_id = inv.id;
    if not found then
      insert into public.payment_applications (user_id, payment_id, invoice_id, amount_cents) values (p_user, p.id, inv.id, amt);
    elsif cur.amount_cents <> amt then
      update public.payment_applications set amount_cents = amt where id = cur.id;
    end if;
  end loop;
end $function$;

create or replace function public.update_payment(p_payment_id uuid, p_customer_id text, p_payment_date date, p_amount_cents bigint, p_deposit_account_id uuid, p_applications jsonb default '[]'::jsonb, p_method text default null, p_reference text default null, p_notes text default null)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); p public.payments; msg text;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public._require_read_committed();
  perform public._lock_payment(u, p_payment_id);                                         -- (1)
  select * into p from public.payments where id = p_payment_id and user_id = u for update;   -- (2)
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then raise exception 'a voided payment cannot be edited' using errcode = '23514'; end if;
  if p_amount_cents is null or p_amount_cents <= 0 then raise exception 'payment amount must be greater than zero' using errcode = '23514'; end if;
  if p_payment_date is null then raise exception 'payment needs a date' using errcode = '23514'; end if;
  if p_customer_id is not null and not exists (select 1 from public.customers where id = p_customer_id and user_id = u) then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;
  perform public._validate_deposit_account(u, p_deposit_account_id);
  msg := public._payment_refund_restriction(u, p.id);
  if msg is not null and ((p.customer_id, p.payment_date, p.amount_cents, p.deposit_account_id) is distinct from (p_customer_id, p_payment_date, p_amount_cents, p_deposit_account_id)) then
    raise exception '%', msg using errcode = '23514';
  end if;
  perform set_config('bcb.app_change_reason', 'payment_edited', true);
  update public.payments set customer_id = p_customer_id, payment_date = p_payment_date, amount_cents = p_amount_cents,
    deposit_account_id = p_deposit_account_id, method = p_method, reference = p_reference, notes = p_notes where id = p.id;
  perform public._set_payment_applications(u, p.id, p_applications);
  perform public._sync_payment_posting(u, p.id);
  return p.id;
end $function$;

create or replace function public.void_payment(p_payment_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); p public.payments; msg text;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public._require_read_committed();
  perform public._lock_payment(u, p_payment_id);                                         -- (1)
  select * into p from public.payments where id = p_payment_id and user_id = u for update;   -- (2)
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then return; end if;
  msg := public._payment_refund_restriction(u, p.id);
  if msg is not null then raise exception '%', msg using errcode = '23514'; end if;
  perform set_config('bcb.app_change_reason', 'payment_voided', true);
  delete from public.payment_applications where payment_id = p.id;
  update public.payments set voided_at = now() where id = p.id;
  perform public._sync_payment_posting(u, p.id);
end $function$;

create or replace function public.apply_payment_to_invoices(p_payment uuid, p_applications jsonb)
 returns integer language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare
  u uuid := (select auth.uid());
  p public.payments;
  a jsonb; inv public.invoices; amt bigint; other bigint; ids text[]; unapplied bigint; added bigint := 0; n int := 0; msg text;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public._require_read_committed();
  if jsonb_typeof(coalesce(p_applications, 'null'::jsonb)) <> 'array' or jsonb_array_length(p_applications) = 0 then
    raise exception 'choose at least one invoice and an amount' using errcode = '22023';
  end if;

  perform public._lock_payment(u, p_payment);                                            -- (1) (this function used to lock invoices first)
  select * into p from public.payments where id = p_payment and user_id = u for update;      -- (2)
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then raise exception 'this payment was voided' using errcode = '23514'; end if;
  msg := public._payment_refund_restriction(u, p.id);
  if msg is not null then raise exception '%', msg using errcode = '23514'; end if;

  ids := array(select distinct x->>'invoice_id' from jsonb_array_elements(p_applications) x order by 1);
  if coalesce(array_length(ids, 1), 0) <> jsonb_array_length(p_applications) then
    raise exception 'an invoice can appear only once' using errcode = '23505';
  end if;
  perform public._lock_invoice_apps(u, i) from unnest(ids) i;                            -- (3)
  perform set_config('bcb.app_change_reason', 'applied_later', true);

  select p.amount_cents - coalesce(sum(amount_cents), 0) into unapplied from public.payment_applications where payment_id = p.id;

  for a in select * from jsonb_array_elements(p_applications) loop
    begin amt := (a->>'amount_cents')::bigint; exception when others then amt := null; end;
    if amt is null or amt <= 0 then raise exception 'each invoice needs an amount greater than zero' using errcode = '23514'; end if;
    select * into inv from public.invoices where id = a->>'invoice_id' and user_id = u;
    if not found then raise exception 'invoice not found' using errcode = 'P0002'; end if;
    if exists (select 1 from public.payment_applications where payment_id = p.id and invoice_id = inv.id) then
      raise exception 'this payment is already applied to invoice %', inv.invoice_number using errcode = '23505';
    end if;
    if public._active_entry(u, 'invoice', inv.id) is null then
      raise exception 'invoice % has not been sent (posted) yet, so it cannot receive a payment', inv.invoice_number using errcode = '23514';
    end if;
    if p.customer_id is null or inv.customer_id is distinct from p.customer_id then
      raise exception 'invoice % does not belong to this payment''s customer', inv.invoice_number using errcode = '23514';
    end if;
    select coalesce(sum(amount_cents), 0) into other from public.payment_applications where invoice_id = inv.id;
    if other + amt > inv.amount then
      raise exception 'applying % to invoice % would exceed its remaining balance (%)', amt, inv.invoice_number, inv.amount - other using errcode = '23514';
    end if;
    added := added + amt;
    if added > unapplied then raise exception 'that is more than the % still unapplied on this payment', unapplied using errcode = '23514'; end if;
    insert into public.payment_applications (user_id, payment_id, invoice_id, amount_cents) values (u, p.id, inv.id, amt);
    n := n + 1;
  end loop;
  return n;
end $function$;

-- 9. Bank matching ----------------------------------------------------------------------------------------------------
alter table public.bank_matches add column customer_refund_id uuid;
alter table public.bank_matches add constraint bank_matches_customer_refund_fkey foreign key (customer_refund_id, user_id) references public.customer_refunds (id, user_id);
create unique index bank_matches_customer_refund_live on public.bank_matches (customer_refund_id) where undone_at is null and customer_refund_id is not null;

alter table public.bank_matches drop constraint bank_matches_kind_check;
alter table public.bank_matches add constraint bank_matches_kind_check check (kind = any (array[
  'expense','payment','owner_draw','owner_contribution','transfer','loan_received','loan_payment','refund','interest','customer_refund']));

alter table public.bank_matches drop constraint bank_matches_one_target;
alter table public.bank_matches add constraint bank_matches_one_target check (
  (expense_id is not null)::int + (payment_id is not null)::int + (owner_transaction_id is not null)::int + (transfer_id is not null)::int
  + (loan_id is not null)::int + (loan_payment_id is not null)::int + (refund_id is not null)::int + (interest_id is not null)::int
  + (customer_refund_id is not null)::int = 1);

alter table public.bank_matches drop constraint bank_matches_kind_target;
alter table public.bank_matches add constraint bank_matches_kind_target check (
  (kind = 'expense' and expense_id is not null and side is null)
  or (kind = 'payment' and payment_id is not null and side is null)
  or (kind in ('owner_draw','owner_contribution') and owner_transaction_id is not null and side is null)
  or (kind = 'transfer' and transfer_id is not null and side is not null)
  or (kind = 'loan_received' and loan_id is not null and side is null)
  or (kind = 'loan_payment' and loan_payment_id is not null and side is null)
  or (kind = 'refund' and refund_id is not null and side is null)
  or (kind = 'interest' and interest_id is not null and side is null)
  or (kind = 'customer_refund' and customer_refund_id is not null and side is null));

create or replace function public._link_bank(p_user uuid, p_txn text, p_kind text, p_target text, p_side text, p_created boolean)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare mid uuid; prob text;
begin
  begin
    insert into public.bank_matches (user_id, plaid_transaction_id, kind, side, created_event, expense_id, payment_id, owner_transaction_id, transfer_id, loan_id, loan_payment_id, refund_id, interest_id, customer_refund_id)
    values (p_user, p_txn, p_kind, p_side, p_created,
      case when p_kind = 'expense' then p_target end,
      case when p_kind = 'payment' then p_target::uuid end,
      case when p_kind in ('owner_draw', 'owner_contribution') then p_target::uuid end,
      case when p_kind = 'transfer' then p_target::uuid end,
      case when p_kind = 'loan_received' then p_target::uuid end,
      case when p_kind = 'loan_payment' then p_target::uuid end,
      case when p_kind = 'refund' then p_target::uuid end,
      case when p_kind = 'interest' then p_target::uuid end,
      case when p_kind = 'customer_refund' then p_target::uuid end)
    returning id into mid;
  exception
    when foreign_key_violation then raise exception 'that recorded item was not found' using errcode = 'P0002';
    when unique_violation then raise exception 'that bank transaction or that recorded item is already linked' using errcode = '23505';
    when invalid_text_representation then raise exception 'that recorded item was not found' using errcode = 'P0002';
  end;
  prob := public._match_problem((select b from public.bank_matches b where b.id = mid));
  if prob is not null then raise exception 'These do not match: %.', prob using errcode = '23514'; end if;
  return mid;
end $function$;

create or replace function public._match_problem(m bank_matches)
 returns text language plpgsql stable security definer set search_path to 'public','pg_temp' as $function$
declare
  t public.plaid_transactions; acct uuid; amt bigint;
  e_acct uuid; e_amt bigint; e_sign int; e_void boolean := false;
  x public.expenses; py public.payments; ow public.owner_transactions; tr public.transfers; ln public.loans; lp public.loan_payments; rf public.refunds; bi public.bank_interest; cr public.customer_refunds;
begin
  select * into t from public.plaid_transactions where id = m.plaid_transaction_id and user_id = m.user_id;
  if not found then return 'the bank transaction does not exist'; end if;
  if t.status <> 'active' then return 'the bank transaction is no longer in your bank feed'; end if;
  acct := public._bank_txn_account(m.user_id, t.plaid_account_id);
  if acct is null then return 'this bank transaction''s account is not set up in your books'; end if;
  amt := abs(t.amount)::bigint;

  case m.kind
    when 'expense' then
      select * into x from public.expenses where id = m.expense_id and user_id = m.user_id;
      if not found then return 'the expense no longer exists'; end if;
      select jl.account_id into e_acct from public.journal_lines jl
       where jl.entry_id = public._active_entry(m.user_id, 'expense', x.id) and jl.credit_cents > 0 limit 1;
      e_amt := x.amount; e_sign := 1;
    when 'payment' then
      select * into py from public.payments where id = m.payment_id and user_id = m.user_id;
      e_acct := py.deposit_account_id; e_amt := py.amount_cents; e_sign := -1; e_void := py.voided_at is not null;
    when 'owner_draw', 'owner_contribution' then
      select * into ow from public.owner_transactions where id = m.owner_transaction_id and user_id = m.user_id;
      if (m.kind = 'owner_draw') <> (ow.kind = 'draw') then return 'this is not that kind of owner transaction'; end if;
      e_acct := ow.account_id; e_amt := ow.amount_cents; e_sign := case ow.kind when 'draw' then 1 else -1 end; e_void := ow.voided_at is not null;
    when 'transfer' then
      select * into tr from public.transfers where id = m.transfer_id and user_id = m.user_id;
      e_amt := tr.amount_cents; e_void := tr.voided_at is not null;
      if m.side = 'from' then e_acct := tr.from_account_id; e_sign := 1; else e_acct := tr.to_account_id; e_sign := -1; end if;
    when 'loan_received' then
      select * into ln from public.loans where id = m.loan_id and user_id = m.user_id;
      e_acct := ln.proceeds_account_id; e_amt := ln.principal_cents; e_sign := -1; e_void := ln.voided_at is not null;
    when 'loan_payment' then
      select * into lp from public.loan_payments where id = m.loan_payment_id and user_id = m.user_id;
      e_acct := lp.paid_from_account_id; e_amt := lp.principal_cents + lp.interest_cents; e_sign := 1; e_void := lp.voided_at is not null;
    when 'refund' then
      select * into rf from public.refunds where id = m.refund_id and user_id = m.user_id;
      e_acct := rf.account_id; e_amt := rf.amount_cents; e_sign := -1; e_void := rf.voided_at is not null;
    when 'interest' then
      select * into bi from public.bank_interest where id = m.interest_id and user_id = m.user_id;
      e_acct := bi.account_id; e_amt := bi.amount_cents; e_sign := -1; e_void := bi.voided_at is not null;
    when 'customer_refund' then
      select * into cr from public.customer_refunds where id = m.customer_refund_id and user_id = m.user_id;
      e_acct := cr.account_id; e_amt := cr.amount_cents; e_sign := 1; e_void := cr.voided_at is not null;   -- money OUT to the customer
  end case;

  if e_void then return 'voided'; end if;
  if sign(t.amount) <> e_sign then
    return case when e_sign = 1 then 'that item is money going out but the bank shows money coming in' else 'that item is money coming in but the bank shows money going out' end;
  end if;
  if e_acct is distinct from acct then return 'that item is for a different account than the bank transaction'; end if;
  if e_amt is distinct from amt then return 'that item is a different amount than the bank transaction'; end if;
  return null;
end $function$;

create or replace function public._bank_candidates(p_user uuid, t plaid_transactions)
 returns table(kind text, target_id text, side text, label text, event_date date, amount_cents bigint, day_diff integer)
 language plpgsql stable security definer set search_path to 'public','pg_temp' as $function$
#variable_conflict use_column
declare acct uuid := public._bank_txn_account(p_user, t.plaid_account_id); amt bigint := abs(t.amount)::bigint;
begin
  if acct is null then return; end if;
  if t.amount > 0 then
    return query
    select 'expense'::text, x.id, null::text, coalesce(nullif(x.vendor, ''), 'Expense') || coalesce(' - ' || nullif(btrim(x.notes), ''), ''), x.date, x.amount::bigint, abs(x.date - t.date)
      from public.expenses x
     where x.user_id = p_user and x.amount = t.amount and abs(x.date - t.date) <= 14
       and (select jl.account_id from public.journal_lines jl where jl.entry_id = public._active_entry(p_user, 'expense', x.id) and jl.credit_cents > 0 limit 1) = acct
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.expense_id = x.id)
    union all
    select 'owner_draw', o.id::text, null, 'Owner took money out', o.txn_date, o.amount_cents, abs(o.txn_date - t.date)
      from public.owner_transactions o
     where o.user_id = p_user and o.kind = 'draw' and o.voided_at is null and o.account_id = acct and o.amount_cents = amt and abs(o.txn_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.owner_transaction_id = o.id)
    union all
    select 'loan_payment', l.id::text, null, 'Loan payment', l.payment_date, l.principal_cents + l.interest_cents, abs(l.payment_date - t.date)
      from public.loan_payments l
     where l.user_id = p_user and l.voided_at is null and l.paid_from_account_id = acct and l.principal_cents + l.interest_cents = amt and abs(l.payment_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.loan_payment_id = l.id)
    union all
    select 'transfer', r.id::text, 'from', case r.kind when 'card_payment' then 'Card payment' else 'Transfer' end || ' to ' || (select name from public.accounts where id = r.to_account_id),
           r.transfer_date, r.amount_cents, abs(r.transfer_date - t.date)
      from public.transfers r
     where r.user_id = p_user and r.voided_at is null and r.from_account_id = acct and r.amount_cents = amt and abs(r.transfer_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.transfer_id = r.id and m.side = 'from')
    union all
    select 'customer_refund', f.id::text, null, 'Money returned to a customer', f.refund_date, f.amount_cents, abs(f.refund_date - t.date)
      from public.customer_refunds f
     where f.user_id = p_user and f.voided_at is null and f.account_id = acct and f.amount_cents = amt and abs(f.refund_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.customer_refund_id = f.id);
  else
    return query
    select 'payment'::text, p.id::text, null::text, 'Payment from ' || coalesce((select c.name from public.customers c where c.id = p.customer_id and c.user_id = p_user), 'a customer'),
           p.payment_date, p.amount_cents, abs(p.payment_date - t.date)
      from public.payments p
     where p.user_id = p_user and p.voided_at is null and p.deposit_account_id = acct and p.amount_cents = amt and abs(p.payment_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.payment_id = p.id)
    union all
    select 'owner_contribution', o.id::text, null, 'Owner put money in', o.txn_date, o.amount_cents, abs(o.txn_date - t.date)
      from public.owner_transactions o
     where o.user_id = p_user and o.kind = 'contribution' and o.voided_at is null and o.account_id = acct and o.amount_cents = amt and abs(o.txn_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.owner_transaction_id = o.id)
    union all
    select 'loan_received', l.id::text, null, 'Loan received: ' || l.name, l.opened_date, l.principal_cents, abs(l.opened_date - t.date)
      from public.loans l
     where l.user_id = p_user and l.voided_at is null and l.proceeds_account_id = acct and l.principal_cents = amt and abs(l.opened_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.loan_id = l.id)
    union all
    select 'transfer', r.id::text, 'to', case r.kind when 'card_payment' then 'Card payment from ' else 'Transfer from ' end || (select name from public.accounts where id = r.from_account_id),
           r.transfer_date, r.amount_cents, abs(r.transfer_date - t.date)
      from public.transfers r
     where r.user_id = p_user and r.voided_at is null and r.to_account_id = acct and r.amount_cents = amt and abs(r.transfer_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.transfer_id = r.id and m.side = 'to')
    union all
    select 'refund', f.id::text, null, 'Refund', f.refund_date, f.amount_cents, abs(f.refund_date - t.date)
      from public.refunds f
     where f.user_id = p_user and f.voided_at is null and f.account_id = acct and f.amount_cents = amt and abs(f.refund_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.refund_id = f.id);
  end if;
end $function$;

create or replace function public.match_bank_transaction(p_txn text, p_kind text, p_target text, p_side text default null)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); t public.plaid_transactions;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  t := public._bank_txn_for_resolve(u, p_txn);
  if p_kind not in ('expense','payment','owner_draw','owner_contribution','transfer','loan_received','loan_payment','refund','customer_refund') then
    raise exception 'unknown kind' using errcode = '22023';
  end if;
  return public._link_bank(u, t.id, p_kind, p_target, case when p_kind = 'transfer' then p_side end, false);
end $function$;

create or replace function public.undo_bank_resolution(p_txn text)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); m public.bank_matches;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into m from public.bank_matches where plaid_transaction_id = p_txn and user_id = u and undone_at is null for update;
  if not found then raise exception 'This transaction is not recorded.' using errcode = 'P0002'; end if;
  update public.bank_matches set undone_at = now(), undone_reason = 'You undid it.'
   where user_id = u and undone_at is null and (id = m.id or (m.transfer_id is not null and transfer_id = m.transfer_id));
  if m.created_event then
    case m.kind
      when 'expense' then perform public.delete_expense(m.expense_id);
      when 'payment' then perform public.void_payment(m.payment_id);
      when 'owner_draw' then perform public.void_owner_transaction(m.owner_transaction_id);
      when 'owner_contribution' then perform public.void_owner_transaction(m.owner_transaction_id);
      when 'transfer' then perform public.void_transfer(m.transfer_id);
      when 'loan_received' then perform public.void_loan(m.loan_id);
      when 'loan_payment' then perform public.void_loan_payment(m.loan_payment_id);
      when 'refund' then perform public.void_refund(m.refund_id);
      when 'interest' then perform public._void_interest(u, m.interest_id);
      when 'customer_refund' then perform public._void_customer_refund(u, m.customer_refund_id);
    end case;
  end if;
end $function$;

create or replace function public.resolve_bank_transaction(p_txn text, p_kind text, p_params jsonb default '{}'::jsonb)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare
  u uuid := auth.uid(); t public.plaid_transactions; acct uuid; amt bigint; confirm boolean := coalesce((p_params->>'confirm_new')::boolean, false);
  other uuid := nullif(p_params->>'other_account_id', '')::uuid; ty text; eid text; new_id uuid; notes text := nullif(btrim(coalesce(p_params->>'notes', '')), '');
  ints bigint;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public.seed_chart_of_accounts(u);
  if p_kind = 'unsure' then
    select * into t from public.plaid_transactions where id = p_txn and user_id = u and status = 'active' for update;
    if not found then raise exception 'transaction not found' using errcode = 'P0002'; end if;
    if t.excluded or exists (select 1 from public.bank_matches where plaid_transaction_id = t.id and user_id = u and undone_at is null) then
      raise exception 'This transaction is already handled.' using errcode = '23514';
    end if;
    update public.plaid_transactions set review_state = 'unsure', review_note = notes, updated_at = now() where id = t.id;
    return null;
  end if;

  t := public._bank_txn_for_resolve(u, p_txn);
  acct := public._bank_txn_account(u, t.plaid_account_id); amt := abs(t.amount)::bigint;
  if p_kind not in ('expense','owner_draw','owner_contribution','loan_payment','loan_received','transfer_to','transfer_from','customer_payment','refund','interest','customer_refund') then
    raise exception 'unknown way to record this transaction' using errcode = '22023';
  end if;
  if p_kind in ('expense','owner_draw','loan_payment','transfer_to','customer_refund') and t.amount <= 0 then
    raise exception 'This is money coming in; it cannot be recorded as money going out.' using errcode = '23514';
  end if;
  if p_kind in ('owner_contribution','loan_received','transfer_from','customer_payment','refund','interest') and t.amount >= 0 then
    raise exception 'This is money going out; it cannot be recorded as money coming in.' using errcode = '23514';
  end if;

  if not confirm then
    if exists (select 1 from public._bank_candidates(u, t)) then
      raise exception 'You already recorded something that looks like this. Match it instead, or confirm this is a separate one.' using errcode = 'BC001';
    end if;
    if exists (select 1 from public.bank_transfer_proposals() p where p.out_txn = t.id or p.in_txn = t.id) then
      raise exception 'This looks like a transfer between your own accounts. Confirm the pair instead, or confirm this is a separate one.' using errcode = 'BC001';
    end if;
  end if;

  case p_kind
    when 'expense' then
      eid := gen_random_uuid()::text;
      perform public.save_expense(jsonb_build_object('id', eid, 'date', t.date, 'vendor', coalesce(t.merchant_name, t.name),
        'category', p_params->>'category', 'amount', t.amount, 'notes', coalesce(notes, 'Imported from bank transaction.')), acct);
      return public._link_bank(u, t.id, 'expense', eid, null, true);
    when 'owner_draw' then
      new_id := public._write_owner_txn(u, null, 'draw', t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'owner_draw', new_id::text, null, true);
    when 'owner_contribution' then
      new_id := public._write_owner_txn(u, null, 'contribution', t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'owner_contribution', new_id::text, null, true);
    when 'loan_payment' then
      ints := coalesce((p_params->>'interest_cents')::bigint, 0);
      if ints < 0 or ints >= amt then raise exception 'Interest must be less than the payment amount.' using errcode = '23514'; end if;
      new_id := public.record_loan_payment((p_params->>'loan_id')::uuid, t.date, amt - ints, ints, acct, notes);
      return public._link_bank(u, t.id, 'loan_payment', new_id::text, null, true);
    when 'loan_received' then
      new_id := public.record_loan(coalesce(nullif(btrim(p_params->>'name'), ''), 'Loan'), nullif(btrim(coalesce(p_params->>'lender', '')), ''), amt, t.date, acct,
                               nullif(p_params->>'interest_rate_bps', '')::int, notes);
      return public._link_bank(u, t.id, 'loan_received', new_id::text, null, true);
    when 'transfer_to' then
      if other is null then raise exception 'Choose the account the money went to.' using errcode = '23514'; end if;
      select type into ty from public.accounts where id = other and user_id = u;
      new_id := public._write_transfer(u, null, case when ty = 'liability' then 'card_payment' else 'transfer' end, t.date, amt, acct, other, notes);
      return public._link_bank(u, t.id, 'transfer', new_id::text, 'from', true);
    when 'transfer_from' then
      if other is null then raise exception 'Choose the account the money came from.' using errcode = '23514'; end if;
      select type into ty from public.accounts where id = acct;
      new_id := public._write_transfer(u, null, case when ty = 'liability' then 'card_payment' else 'transfer' end, t.date, amt, other, acct, notes);
      return public._link_bank(u, t.id, 'transfer', new_id::text, 'to', true);
    when 'customer_payment' then
      if nullif(p_params->>'customer_id', '') is null then raise exception 'Choose the customer who paid.' using errcode = '23514'; end if;
      new_id := public.record_payment(p_params->>'customer_id', t.date, amt, acct, coalesce(p_params->'applications', '[]'::jsonb),
                                  coalesce(nullif(p_params->>'method', ''), 'other'), nullif(p_params->>'reference', ''), notes);
      return public._link_bank(u, t.id, 'payment', new_id::text, null, true);
    when 'refund' then
      new_id := public._write_refund(u, null, t.date, amt, acct, p_params->>'category', notes);
      return public._link_bank(u, t.id, 'refund', new_id::text, null, true);
    when 'interest' then
      new_id := public._write_interest(u, null, t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'interest', new_id::text, null, true);
    when 'customer_refund' then
      if nullif(p_params->>'payment_id', '') is null then raise exception 'Choose the payment this money is being returned for.' using errcode = '23514'; end if;
      new_id := public._write_customer_refund(u, (p_params->>'payment_id')::uuid, nullif(p_params->>'invoice_id', ''), t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'customer_refund', new_id::text, null, true);
  end case;
  return null;
end $function$;

-- 10. Views (re-assert security_invoker after replace) ----------------------------------------------------------------------
create or replace view public.bank_feed as
 SELECT t.id, t.user_id, t.date, t.name, t.merchant_name, t.amount, t.pending, t.plaid_category, t.plaid_account_id, t.excluded, t.review_state, t.review_note,
    a.id AS account_id, a.name AS account_name, a.type AS account_type,
    m.id AS match_id, m.kind AS match_kind, m.side AS match_side, m.created_event AS match_created_event,
    COALESCE(m.expense_id, (m.payment_id)::text, (m.owner_transaction_id)::text, (m.transfer_id)::text, (m.loan_id)::text, (m.loan_payment_id)::text, (m.refund_id)::text, (m.interest_id)::text, (m.customer_refund_id)::text) AS match_target,
        CASE
            WHEN (m.id IS NOT NULL) THEN 'recorded'::text
            WHEN t.excluded THEN 'excluded'::text
            WHEN (t.review_state = 'unsure'::text) THEN 'unsure'::text
            WHEN t.pending THEN 'pending'::text
            ELSE 'needs_review'::text
        END AS state,
    ((ob.as_of IS NOT NULL) AND (t.date <= ob.as_of) AND (NOT t.force_review)) AS before_start
   FROM ((((plaid_transactions t
     LEFT JOIN bank_accounts b ON (((b.user_id = t.user_id) AND (b.plaid_account_id = t.plaid_account_id))))
     LEFT JOIN accounts a ON (((a.user_id = t.user_id) AND (a.bank_account_id = b.id))))
     LEFT JOIN opening_balances ob ON ((ob.account_id = a.id)))
     LEFT JOIN bank_matches m ON (((m.user_id = t.user_id) AND (m.plaid_transaction_id = t.id) AND (m.undone_at IS NULL))))
  WHERE (t.status = 'active'::text);
alter view public.bank_feed set (security_invoker = true);

create or replace view public.reconciliation_unlinked_items as
 WITH acct AS (
         SELECT a.id AS account_id, a.user_id, a.type, a.name
           FROM (accounts a JOIN bank_accounts b ON (((b.id = a.bank_account_id) AND (b.user_id = a.user_id))))
          WHERE ((a.system_key IS NULL) AND (b.plaid_account_id IS NOT NULL))
        ), lines AS (
         SELECT ac.account_id, ac.user_id, ac.name AS account_name, e.source_type, e.source_id, e.entry_date, e.reverses_entry_id, e.memo,
                CASE WHEN (ac.type = 'asset'::text) THEN (l.debit_cents - l.credit_cents) ELSE (l.credit_cents - l.debit_cents) END AS effect_cents
           FROM ((acct ac JOIN journal_lines l ON ((l.account_id = ac.account_id))) JOIN journal_entries e ON ((e.id = l.entry_id)))
          WHERE (e.source_type <> 'opening_balance'::text)
        ), linked AS (
         SELECT a2.id AS account_id,
                CASE m.kind WHEN 'loan_received'::text THEN 'loan'::text ELSE m.kind END AS source_type,
            COALESCE(m.expense_id, (m.payment_id)::text, (m.owner_transaction_id)::text, (m.transfer_id)::text, (m.loan_id)::text, (m.loan_payment_id)::text, (m.refund_id)::text, (m.interest_id)::text, (m.customer_refund_id)::text) AS source_id
           FROM (((bank_matches m
             JOIN plaid_transactions t ON (((t.id = m.plaid_transaction_id) AND (t.user_id = m.user_id))))
             JOIN bank_accounts b ON (((b.user_id = t.user_id) AND (b.plaid_account_id = t.plaid_account_id))))
             JOIN accounts a2 ON (((a2.bank_account_id = b.id) AND (a2.user_id = b.user_id))))
          WHERE (m.undone_at IS NULL)
        ), grouped AS (
         SELECT ln.account_id, ln.user_id, ln.account_name, ln.source_type, ln.source_id,
            max(ln.entry_date) FILTER (WHERE (ln.reverses_entry_id IS NULL)) AS entry_date,
            max(ln.memo) FILTER (WHERE (ln.reverses_entry_id IS NULL)) AS memo,
            (sum(ln.effect_cents))::bigint AS effect_cents
           FROM lines ln
          WHERE (NOT (EXISTS ( SELECT 1 FROM linked k
                  WHERE ((k.account_id = ln.account_id) AND (k.source_type = ln.source_type) AND (k.source_id = ln.source_id)))))
          GROUP BY ln.account_id, ln.user_id, ln.account_name, ln.source_type, ln.source_id
         HAVING (sum(ln.effect_cents) <> (0)::numeric)
        )
 SELECT g.account_id, g.user_id, g.account_name, g.source_type, g.source_id, g.entry_date, g.memo, g.effect_cents,
    ((ob.as_of IS NULL) OR (g.entry_date > ob.as_of)) AS after_start
   FROM (grouped g LEFT JOIN opening_balances ob ON ((ob.account_id = g.account_id)));
alter view public.reconciliation_unlinked_items set (security_invoker = true);

create or replace view public.money_activity as
 SELECT (t.id)::text AS id, t.user_id, t.kind, t.transfer_date AS event_date, t.amount_cents, NULL::text AS label, t.from_account_id AS account_id, t.to_account_id AS other_account_id,
    t.notes, NULL::bigint AS interest_cents, NULL::uuid AS loan_id, NULL::text AS category, t.voided_at, t.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = t.user_id) AND (m.undone_at IS NULL) AND (m.transfer_id = t.id)))) AS bank_linked
   FROM transfers t
UNION ALL
 SELECT (o.id)::text, o.user_id,
        CASE o.kind WHEN 'draw'::text THEN 'owner_draw'::text ELSE 'owner_contribution'::text END,
    o.txn_date, o.amount_cents, NULL::text, o.account_id, NULL::uuid, o.notes, NULL::bigint, NULL::uuid, NULL::text, o.voided_at, o.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = o.user_id) AND (m.undone_at IS NULL) AND (m.owner_transaction_id = o.id))))
   FROM owner_transactions o
UNION ALL
 SELECT (l.id)::text, l.user_id, 'loan_received'::text, l.opened_date, l.principal_cents, l.name, l.proceeds_account_id, NULL::uuid, l.notes, NULL::bigint, l.id, NULL::text, l.voided_at, l.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = l.user_id) AND (m.undone_at IS NULL) AND (m.loan_id = l.id))))
   FROM loans l WHERE (l.origin = 'cash'::text)
UNION ALL
 SELECT (p.id)::text, p.user_id, 'loan_payment'::text, p.payment_date, (p.principal_cents + p.interest_cents),
    ( SELECT ln.name FROM loans ln WHERE (ln.id = p.loan_id)), p.paid_from_account_id, NULL::uuid, p.notes, p.interest_cents, p.loan_id, NULL::text, p.voided_at, p.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = p.user_id) AND (m.undone_at IS NULL) AND (m.loan_payment_id = p.id))))
   FROM loan_payments p
UNION ALL
 SELECT (r.id)::text, r.user_id, 'refund'::text, r.refund_date, r.amount_cents, NULL::text, r.account_id, NULL::uuid, r.notes, NULL::bigint, NULL::uuid,
    ( SELECT a.name FROM accounts a WHERE (a.id = r.expense_account_id)), r.voided_at, r.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = r.user_id) AND (m.undone_at IS NULL) AND (m.refund_id = r.id))))
   FROM refunds r
UNION ALL
 SELECT (i.id)::text, i.user_id, 'interest'::text, i.interest_date, i.amount_cents, NULL::text, i.account_id, NULL::uuid, i.notes, NULL::bigint, NULL::uuid,
    ( SELECT a.name FROM accounts a WHERE (a.id = i.income_account_id)), i.voided_at, i.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = i.user_id) AND (m.undone_at IS NULL) AND (m.interest_id = i.id))))
   FROM bank_interest i
UNION ALL
 -- customer refunds (money OUT to a customer). category carries the kind ('overpayment' or 'sales') for the screens to word.
 SELECT (cr.id)::text, cr.user_id, 'customer_refund'::text, cr.refund_date, cr.amount_cents,
    ( SELECT c.name FROM payments py JOIN customers c ON ((c.id = py.customer_id) AND (c.user_id = py.user_id)) WHERE ((py.id = cr.payment_id) AND (py.user_id = cr.user_id))),
    cr.account_id, NULL::uuid, cr.notes, NULL::bigint, NULL::uuid, cr.kind, cr.voided_at, cr.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = cr.user_id) AND (m.undone_at IS NULL) AND (m.customer_refund_id = cr.id))))
   FROM customer_refunds cr
UNION ALL
 SELECT (f.id)::text, f.user_id, 'equipment'::text, f.acquired_date, f.cost_cents, f.name, NULL::uuid, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, f.voided_at, f.created_at, false
   FROM fixed_assets f
UNION ALL
 SELECT (y.id)::text, y.user_id, 'customer_payment'::text, y.payment_date, y.amount_cents,
    ( SELECT c.name FROM customers c WHERE ((c.id = y.customer_id) AND (c.user_id = y.user_id))), y.deposit_account_id, NULL::uuid, y.notes, NULL::bigint, NULL::uuid, NULL::text, y.voided_at, y.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = y.user_id) AND (m.undone_at IS NULL) AND (m.payment_id = y.id))))
   FROM payments y;
alter view public.money_activity set (security_invoker = true);

-- 11. Permissions: internal functions are not callable by anon/authenticated; only the API below is. ----------------------------
revoke all on function
  public._lock_payment(uuid, uuid), public._lock_invoice_apps(uuid, text), public._require_read_committed(),
  public._validate_refund_account(uuid, uuid), public._customer_refund_debit_account(uuid, text), public._payment_refund_restriction(uuid, uuid),
  public._check_invoice_refunds(text), public._check_invoice_refunds_locked(text), public._check_customer_refund_payment(uuid),
  public._sync_customer_refund_posting(uuid, uuid), public._check_customer_refund(uuid),
  public._write_customer_refund(uuid, uuid, text, date, bigint, uuid, text), public._void_customer_refund(uuid, uuid),
  public._tg_customer_refund_guard(), public.customer_refunds_block_delete_when_posted(), public._tg_customer_refund_check(),
  public._tg_payment_refund_guard(), public._tg_payment_refund_check(), public._tg_app_refund_guard(), public._tg_app_history(),
  public._tg_app_refund_check(), public._tg_history_append_only(), public._tg_history_no_truncate(), public._tg_invoice_refund_guard(), public._tg_invoice_refund_check()
  from public, anon, authenticated;
revoke all on function public.record_customer_refund(uuid, text, date, bigint, uuid, text), public.void_customer_refund(uuid) from public, anon;
grant execute on function public.record_customer_refund(uuid, text, date, bigint, uuid, text), public.void_customer_refund(uuid) to authenticated;

-- 12. Post-check: retained audit history was neither deleted, rewritten nor duplicated by this migration. A failure rolls the whole migration back.
do $history_post_check$
declare before text := current_setting('bcb.phase1_history_digest', true); after text;
begin
  if to_regclass('public.payment_application_history') is null then raise exception 'post-check: payment_application_history is missing'; end if;
  select count(*) || ':' || coalesce(md5(string_agg(h::text, '|' order by h.id)), 'empty') into after from public.payment_application_history h;
  if before is null then raise exception 'post-check: the pre-flight fingerprint of the history is missing'; end if;
  if before = 'none' then
    if after <> '0:empty' then raise exception 'post-check: a newly created history table is not empty (%)', after; end if;
  elsif before <> after then
    raise exception 'post-check: retained payment history changed during this migration (before %, after %)', before, after;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.payment_application_history'::regclass and t.tgname = 'payment_application_history_append_only' and t.tgenabled = 'O') then
    raise exception 'post-check: the append-only trigger on payment_application_history is missing or disabled';
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.payment_application_history'::regclass and t.tgname = 'payment_application_history_no_truncate' and t.tgenabled = 'O') then
    raise exception 'post-check: the truncate guard on payment_application_history is missing or disabled';
  end if;
  if has_table_privilege('service_role', 'public.payment_application_history', 'truncate') or has_table_privilege('authenticated', 'public.payment_application_history', 'truncate') or has_table_privilege('anon', 'public.payment_application_history', 'truncate') then
    raise exception 'post-check: a non-owner role can still truncate payment_application_history';
  end if;
end $history_post_check$;
