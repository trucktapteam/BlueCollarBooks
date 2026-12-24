-- Run as bcb_test_owner AFTER the baseline is loaded. Mirrors production's default privileges for objects created by its
-- owner role in schema public (tables arwdDxtm, functions X, sequences rwU for anon/authenticated/service_role), so the
-- Phase 1 migration's new objects get the same default grants they would get in production, and its REVOKEs matter.
alter default privileges for role bcb_test_owner in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role bcb_test_owner in schema public grant execute on functions to anon, authenticated, service_role;
alter default privileges for role bcb_test_owner in schema public grant all on sequences to anon, authenticated, service_role;
