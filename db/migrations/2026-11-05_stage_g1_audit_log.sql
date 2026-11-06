-- Stage G1: lightweight audit log of consequential financial/security mutations.
-- Who did what, when. Never stores secrets, tokens, passwords or row contents:
-- only the table/action, the row id and the NAMES of changed columns.

create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  occurred_at timestamptz not null default now(),
  actor_id uuid,                 -- auth.uid() at the time; null = server/service role
  action text not null,          -- e.g. 'expenses.insert', 'bank.disconnect'
  entity_type text not null,
  entity_id text,
  details jsonb not null default '{}'::jsonb,
  constraint audit_log_details_object check (jsonb_typeof(details) = 'object'),
  constraint audit_log_details_small check (pg_column_size(details) <= 2000)
);

create index if not exists audit_log_user_time_idx on public.audit_log (user_id, occurred_at desc);

alter table public.audit_log enable row level security;

drop policy if exists audit_log_select_own on public.audit_log;
create policy audit_log_select_own on public.audit_log
  for select to authenticated using (user_id = (select auth.uid()));

-- Append-only for everyone: no insert/update/delete from app roles.
revoke all on public.audit_log from public, anon, authenticated;
grant select on public.audit_log to authenticated;

-- Immutable: block UPDATE/DELETE even for privileged roles, except the
-- cascade that happens when the owning auth user is deleted.
create or replace function public._audit_log_immutable()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from auth.users u where u.id = old.user_id) then
    return old;  -- owning user is gone (cascade)
  end if;
  raise exception 'audit_log is append-only' using errcode = '42501';
end $$;

revoke all on function public._audit_log_immutable() from public, anon, authenticated;

drop trigger if exists audit_log_immutable on public.audit_log;
create trigger audit_log_immutable before update or delete on public.audit_log
  for each row execute function public._audit_log_immutable();

-- Server-side event writer (service role / SECURITY DEFINER callers only).
create or replace function public.audit_record(
  p_user_id uuid, p_action text, p_entity_type text, p_entity_id text, p_details jsonb default '{}'::jsonb
) returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.audit_log(user_id, actor_id, action, entity_type, entity_id, details)
  values (p_user_id, (select auth.uid()), p_action, p_entity_type, p_entity_id, coalesce(p_details, '{}'::jsonb));
end $$;
revoke all on function public.audit_record(uuid, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.audit_record(uuid, text, text, text, jsonb) to service_role;

-- Generic row trigger. Records only table, op, row id and changed column names.
create or replace function public._tg_audit_row()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_new jsonb; v_old jsonb; v_row jsonb; v_changed text[]; v_id text; v_user uuid;
begin
  if tg_op = 'DELETE' then v_row := to_jsonb(old); else v_row := to_jsonb(new); end if;
  v_user := (v_row->>'user_id')::uuid;
  -- the whole user is being deleted (cascade): their audit rows go with them, nothing to record
  if not exists (select 1 from auth.users u where u.id = v_user) then return null; end if;
  v_id := coalesce(v_row->>'id', v_row->>'account_id');
  if tg_op = 'UPDATE' then
    v_new := to_jsonb(new); v_old := to_jsonb(old);
    select coalesce(array_agg(k order by k), '{}') into v_changed
      from jsonb_object_keys(v_new) k
     where k not in ('updated_at') and v_new->k is distinct from v_old->k;
    if v_changed = '{}' then return null; end if;   -- nothing meaningful changed
  end if;
  insert into public.audit_log(user_id, actor_id, action, entity_type, entity_id, details)
  values (v_user, (select auth.uid()), tg_table_name || '.' || lower(tg_op), tg_table_name, v_id,
          case when tg_op = 'UPDATE' then jsonb_build_object('changed', to_jsonb(v_changed)) else '{}'::jsonb end);
  return null;
end $$;
revoke all on function public._tg_audit_row() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array[
    'transfers','owner_transactions','loans','loan_payments','fixed_assets','payments',
    'payment_applications','refunds','expenses','invoices','bank_matches','journal_entries'
  ] loop
    execute format('drop trigger if exists audit_row on public.%I', t);
    execute format('create trigger audit_row after insert or update or delete on public.%I
                    for each row execute function public._tg_audit_row()', t);
  end loop;
end $$;
