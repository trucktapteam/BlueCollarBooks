-- Stage G3 (step 1 of 2): ciphertext column for Plaid access tokens. Applied.
-- Step 2 (db/pending/stage_g3_drop_plaintext_token.sql) is applied only after the backfill is verified.
alter table public.plaid_items add column if not exists access_token_enc text;
alter table public.plaid_items alter column access_token drop not null;
alter table public.plaid_items drop constraint if exists plaid_items_has_token;
alter table public.plaid_items add constraint plaid_items_has_token
  check (access_token is not null or access_token_enc is not null);
alter table public.plaid_items drop constraint if exists plaid_items_enc_format;
alter table public.plaid_items add constraint plaid_items_enc_format
  check (access_token_enc is null or access_token_enc ~ '^v1\.[A-Za-z0-9_-]{1,32}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$');
comment on column public.plaid_items.access_token is 'LEGACY plaintext token. Being removed: see stage_g3 backfill. New rows must leave this null.';
comment on column public.plaid_items.access_token_enc is 'AES-256-GCM ciphertext v1.<kid>.<iv>.<ct+tag>; key lives in server env only.';
