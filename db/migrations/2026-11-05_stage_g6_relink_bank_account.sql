-- Stage G6: account continuity across disconnect/reconnect. After a reconnect Plaid gives new account ids, so the app
-- creates a NEW books account. This lets the person say, explicitly, "this is the same real account as my earlier
-- one": the earlier books account (with all its history) is re-attached to the new connection, and the empty
-- auto-created account is removed. Nothing is merged silently, nothing is guessed, and history is never rewritten.
-- Only allowed while the new account is still empty (no ledger entries); otherwise two histories already exist and a
-- person has to look at it, so we refuse rather than merge.

create or replace function public.relink_candidates()
returns table (
  bank_account_id text, bank_name text, last4 text, account_type text,
  candidate_account_id uuid, candidate_name text, name_matches_last4 boolean
) language sql stable security definer set search_path = public, pg_temp as $$
  select b.id, b.name, b.last4, n.type, c.id, c.name,
         (b.last4 is not null and b.last4 <> '' and c.name ilike '%' || b.last4 || '%')
    from public.bank_accounts b
    join public.accounts n on n.bank_account_id = b.id and n.user_id = b.user_id and n.system_key is null
    join public.accounts c on c.user_id = b.user_id and c.system_key is null and c.bank_account_id is null
                          and c.type = n.type and c.id <> n.id
   where b.user_id = (select auth.uid())
     and b.plaid_account_id is not null
     and not exists (select 1 from public.journal_lines l where l.account_id = n.id)
     and exists (select 1 from public.journal_lines l where l.account_id = c.id)   -- the earlier account has real history
   order by b.id, 7 desc, c.name;
$$;
revoke all on function public.relink_candidates() from public, anon;
grant execute on function public.relink_candidates() to authenticated;

create or replace function public.relink_bank_account(p_bank_account_id text, p_books_account_id uuid)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  u uuid := (select auth.uid());
  fresh public.accounts; old public.accounts;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  if not exists (select 1 from public.bank_accounts where id = p_bank_account_id and user_id = u and plaid_account_id is not null) then
    raise exception 'connected bank account not found' using errcode = 'P0002';
  end if;
  select * into fresh from public.accounts where bank_account_id = p_bank_account_id and user_id = u and system_key is null;
  if not found then raise exception 'no books account for that bank account' using errcode = 'P0002'; end if;
  select * into old from public.accounts where id = p_books_account_id and user_id = u;
  if not found then raise exception 'earlier account not found' using errcode = 'P0002'; end if;
  if old.system_key is not null then raise exception 'that is a built-in account' using errcode = '23514'; end if;
  if old.bank_account_id is not null then raise exception 'that account is already connected to a bank' using errcode = '23514'; end if;
  if old.type is distinct from fresh.type then raise exception 'a card cannot be linked to a bank account (or the reverse)' using errcode = '23514'; end if;
  if old.id = fresh.id then raise exception 'choose the earlier account' using errcode = '22023'; end if;
  if exists (select 1 from public.journal_lines where account_id = fresh.id) then
    raise exception 'the new connection already has entries recorded, so it cannot be linked automatically' using errcode = '23514';
  end if;

  -- free the (unique) bank link, drop the empty auto-created account, then attach the earlier account
  update public.accounts set bank_account_id = null where id = fresh.id;
  delete from public.accounts where id = fresh.id;
  update public.accounts set bank_account_id = p_bank_account_id, is_active = true where id = old.id;

  perform public.audit_record(u, 'accounts.relink', 'accounts', old.id::text, jsonb_build_object('bank_account_id', p_bank_account_id));
  return old.id;
end $$;
revoke all on function public.relink_bank_account(text, uuid) from public, anon;
grant execute on function public.relink_bank_account(text, uuid) to authenticated;
