-- Account selection: a bank connection may return more accounts than the customer wants. Nothing Plaid returns is
-- added to the books until the customer explicitly chooses it on a BCB confirmation screen (nothing preselected).
--
--  * plaid_items.status: 'active' (every existing row) or 'pending_selection' (connected, waiting for the customer).
--    A pending item has an expiry; it is never synced; if it is abandoned the token is revoked at Plaid and the row
--    (with its encrypted token) is deleted.
--  * plaid_staged_accounts: what Plaid returned for a pending item. Server-only (no direct access for signed-in users).
--  * confirm_staged_accounts / discard_pending_item: the only ways out of 'pending_selection'. Service role only.
-- Existing connections, accounts, transactions, opening balances and ledger entries are not touched.

alter table public.plaid_items
  add column if not exists status text not null default 'active',
  add column if not exists pending_expires_at timestamptz;

alter table public.plaid_items drop constraint if exists plaid_items_status_check;
alter table public.plaid_items add constraint plaid_items_status_check
  check (status in ('active', 'pending_selection') and (status = 'active' or pending_expires_at is not null));

create table if not exists public.plaid_staged_accounts (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null,
  item_id          text not null,
  plaid_account_id text not null,
  name             text not null,
  last4            text not null default '',
  subtype          text,
  official_name    text,
  balance_cents    bigint not null default 0,
  -- set when the account cannot be chosen (e.g. it looks like an account already connected); shown to the customer
  blocked_reason   text,
  created_at       timestamptz not null default now(),
  constraint plaid_staged_accounts_unique unique (item_id, plaid_account_id),
  constraint plaid_staged_accounts_item_fk foreign key (item_id, user_id)
    references public.plaid_items (item_id, user_id) on delete cascade
);
create index if not exists plaid_staged_accounts_user_idx on public.plaid_staged_accounts (user_id);
create index if not exists plaid_items_pending_idx on public.plaid_items (pending_expires_at) where status = 'pending_selection';

alter table public.plaid_staged_accounts enable row level security;
-- No policies and no grants: only the server (service role) reads or writes staged accounts.
revoke all on public.plaid_staged_accounts from public, anon, authenticated;

create or replace function public.confirm_staged_accounts(p_user uuid, p_item text, p_plaid_account_ids text[])
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  it record; s record; ids text[]; n_ok int := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('plaid-select|' || p_user::text, 0));

  select * into it from public.plaid_items where item_id = p_item and user_id = p_user for update;
  if not found then raise exception 'unknown bank connection for this user' using errcode = '42501'; end if;
  if it.status <> 'pending_selection' then raise exception 'this connection is not waiting for a selection' using errcode = '22023'; end if;
  if it.pending_expires_at is null or it.pending_expires_at <= now() then
    raise exception 'this selection has expired - connect again' using errcode = '22023';
  end if;

  select coalesce(array_agg(distinct x), '{}') into ids from unnest(coalesce(p_plaid_account_ids, '{}')) x;
  if cardinality(ids) = 0 then raise exception 'choose at least one account' using errcode = '22023'; end if;

  if exists (select 1 from unnest(ids) x where not exists (
       select 1 from public.plaid_staged_accounts g where g.item_id = p_item and g.user_id = p_user and g.plaid_account_id = x)) then
    raise exception 'unknown account in selection' using errcode = '22023';
  end if;
  if exists (select 1 from public.plaid_staged_accounts g
              where g.item_id = p_item and g.user_id = p_user and g.plaid_account_id = any (ids) and g.blocked_reason is not null) then
    raise exception 'one of the chosen accounts cannot be added' using errcode = '22023';
  end if;
  if exists (select 1 from public.bank_accounts b where b.plaid_account_id = any (ids)) then
    raise exception 'one of the chosen accounts is already connected' using errcode = '23505';
  end if;

  for s in select * from public.plaid_staged_accounts g
            where g.item_id = p_item and g.user_id = p_user and g.plaid_account_id = any (ids) order by g.name loop
    insert into public.bank_accounts (id, user_id, name, last4, balance, last_updated, plaid_item_id, plaid_account_id, subtype, official_name)
    values (gen_random_uuid()::text, p_user, s.name, s.last4, s.balance_cents::int, to_char(current_date, 'YYYY-MM-DD'),
            p_item, s.plaid_account_id, s.subtype, s.official_name);
    n_ok := n_ok + 1;
  end loop;

  update public.plaid_items set status = 'active', pending_expires_at = null, updated_at = now()
   where item_id = p_item and user_id = p_user;
  delete from public.plaid_staged_accounts where item_id = p_item and user_id = p_user;
  return jsonb_build_object('confirmed', n_ok);
end $$;

-- Removes a connection that is still waiting for a selection (after the token has been revoked at Plaid).
-- Never touches an active connection.
create or replace function public.discard_pending_item(p_user uuid, p_item text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('plaid-select|' || p_user::text, 0));
  delete from public.plaid_items where item_id = p_item and user_id = p_user and status = 'pending_selection';
  get diagnostics n = row_count;
  return n > 0;   -- staged accounts go with it (on delete cascade)
end $$;

revoke all on function public.confirm_staged_accounts(uuid, text, text[]) from public, anon, authenticated;
revoke all on function public.discard_pending_item(uuid, text) from public, anon, authenticated;
grant execute on function public.confirm_staged_accounts(uuid, text, text[]) to service_role;
grant execute on function public.discard_pending_item(uuid, text) to service_role;
