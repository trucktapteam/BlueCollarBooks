-- Used ONLY by the rollback test. Voids the active synthetic refund created by rollback_fixture_commit.sql (user ...f1), as that user, so the test can prove
-- the rollback ALSO refuses when the only refund is voided (the row, its journal entries and its reversal remain). Commits.
do $fx$
declare u uuid := '00000000-0000-4000-8000-0000000000f1'; rid uuid;
begin
  select id into rid from customer_refunds where user_id = u and voided_at is null;
  if rid is null then raise exception 'fixture error: no active refund for the rollback fixture user'; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform void_customer_refund(rid);
  reset role;
end $fx$;
