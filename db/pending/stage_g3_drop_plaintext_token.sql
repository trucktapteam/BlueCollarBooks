-- Stage G3 (step 2 of 2): NOT YET APPLIED. Apply only after:
--   1. PLAID_TOKEN_KEYS / PLAID_TOKEN_ACTIVE_KEY are set in Vercel and the encryption build is deployed,
--   2. scripts/encrypt-plaid-tokens.ts (or a disconnect + reconnect in sandbox) has run, and
--   3. the check below returns 0 and a bank sync still works end to end.
--      select count(*) from plaid_items where access_token_enc is null;
-- Rollback story (sandbox): disconnect and reconnect the bank; no production tokens exist yet.
do $$ begin
  if exists (select 1 from public.plaid_items where access_token_enc is null) then
    raise exception 'refusing to drop plaintext tokens: some rows are not encrypted yet';
  end if;
end $$;
alter table public.plaid_items drop constraint if exists plaid_items_has_token;
alter table public.plaid_items drop column if exists access_token;
alter table public.plaid_items alter column access_token_enc set not null;
