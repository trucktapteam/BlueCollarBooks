-- Stage G5a: bank transactions dated on/before an account's starting-balance date are already inside that starting
-- balance, so they are hidden from "To review" by default and live in an "Earlier" list instead (never deleted).
-- "Put in review anyway" is an explicit, audited choice (force_review).

alter table public.plaid_transactions add column if not exists force_review boolean not null default false;

create or replace view public.bank_feed as
 SELECT t.id,
    t.user_id,
    t.date,
    t.name,
    t.merchant_name,
    t.amount,
    t.pending,
    t.plaid_category,
    t.plaid_account_id,
    t.excluded,
    t.review_state,
    t.review_note,
    a.id AS account_id,
    a.name AS account_name,
    a.type AS account_type,
    m.id AS match_id,
    m.kind AS match_kind,
    m.side AS match_side,
    m.created_event AS match_created_event,
    COALESCE(m.expense_id, m.payment_id::text, m.owner_transaction_id::text, m.transfer_id::text, m.loan_id::text, m.loan_payment_id::text, m.refund_id::text) AS match_target,
        CASE
            WHEN m.id IS NOT NULL THEN 'recorded'::text
            WHEN t.excluded THEN 'excluded'::text
            WHEN t.review_state = 'unsure'::text THEN 'unsure'::text
            WHEN t.pending THEN 'pending'::text
            ELSE 'needs_review'::text
        END AS state,
    (ob.as_of IS NOT NULL AND t.date <= ob.as_of AND NOT t.force_review) AS before_start
   FROM plaid_transactions t
     LEFT JOIN bank_accounts b ON b.user_id = t.user_id AND b.plaid_account_id = t.plaid_account_id
     LEFT JOIN accounts a ON a.user_id = t.user_id AND a.bank_account_id = b.id
     LEFT JOIN opening_balances ob ON ob.account_id = a.id
     LEFT JOIN bank_matches m ON m.user_id = t.user_id AND m.plaid_transaction_id = t.id AND m.undone_at IS NULL
  WHERE t.status = 'active'::text;

-- CREATE OR REPLACE VIEW resets view options: ALWAYS re-assert tenant safety (RLS of the caller applies).
alter view public.bank_feed set (security_invoker = true);

create or replace function public.put_in_review(p_id text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'not signed in' using errcode = '28000'; end if;
  update public.plaid_transactions set force_review = true where id = p_id and user_id = v_uid;
  if not found then raise exception 'bank transaction not found' using errcode = 'P0002'; end if;
  perform public.audit_record(v_uid, 'bank_transactions.put_in_review', 'plaid_transactions', p_id, '{}'::jsonb);
end $$;
revoke all on function public.put_in_review(text) from public, anon;
grant execute on function public.put_in_review(text) to authenticated;
