-- Stage G5b: allocate an existing (partly) unapplied customer payment to invoices, later.
-- The user chooses every invoice and amount; nothing is inferred. It only ADDS applications (it never
-- changes or removes existing ones). Applications are a sub-ledger over the same A/R, so no journal entry is
-- created or changed: the payment's deposit and customer-credit posting stay exactly as recorded.
create or replace function public.apply_payment_to_invoices(p_payment uuid, p_applications jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  u uuid := (select auth.uid());
  p public.payments;
  a jsonb; inv public.invoices; amt bigint; other bigint; ids text[]; unapplied bigint; added bigint := 0; n int := 0;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  if jsonb_typeof(coalesce(p_applications, 'null'::jsonb)) <> 'array' or jsonb_array_length(p_applications) = 0 then
    raise exception 'choose at least one invoice and an amount' using errcode = '22023';
  end if;

  select * into p from public.payments where id = p_payment and user_id = u;
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then raise exception 'this payment was voided' using errcode = '23514'; end if;

  ids := array(select distinct x->>'invoice_id' from jsonb_array_elements(p_applications) x order by 1);
  if coalesce(array_length(ids, 1), 0) <> jsonb_array_length(p_applications) then
    raise exception 'an invoice can appear only once' using errcode = '23505';
  end if;
  -- same lock key as _set_payment_applications so concurrent allocations cannot over-apply an invoice
  perform pg_advisory_xact_lock(hashtextextended(u::text || '|invoice-apps|' || i, 2)) from unnest(ids) i;
  perform pg_advisory_xact_lock(hashtextextended(u::text || '|payment-apps|' || p.id::text, 2));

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
end $$;
revoke all on function public.apply_payment_to_invoices(uuid, jsonb) from public, anon;
grant execute on function public.apply_payment_to_invoices(uuid, jsonb) to authenticated;
