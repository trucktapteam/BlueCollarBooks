-- Stage G2 tests: rate_limit_hit (atomic counter) and its privileges.
-- One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  r jsonb; i int;
  results text[] := '{}'; failures text[] := '{}';
begin
  r := rate_limit_hit('t:one', 60, 3);
  if (r->>'allowed')::boolean and (r->>'remaining')::int = 2 then results := results || 'PASS first hit is allowed and reports what is left'::text; else failures := failures || ('FAIL first ' || r::text); end if;
  perform rate_limit_hit('t:one', 60, 3); perform rate_limit_hit('t:one', 60, 3);
  r := rate_limit_hit('t:one', 60, 3);
  if not (r->>'allowed')::boolean and (r->>'retry_after')::int between 1 and 60 then results := results || 'PASS the hit over the limit is refused with a retry time'::text; else failures := failures || ('FAIL over ' || r::text); end if;
  r := rate_limit_hit('t:two', 60, 3);
  if (r->>'allowed')::boolean then results := results || 'PASS a different key is counted separately'::text; else failures := failures || 'FAIL separate key'::text; end if;
  r := rate_limit_hit('t:three', 3600, 1); r := rate_limit_hit('t:three', 3600, 1);
  if not (r->>'allowed')::boolean then results := results || 'PASS a 1-hit-per-window cooldown refuses the second hit'::text; else failures := failures || 'FAIL cooldown'::text; end if;

  for i in 1..50 loop perform rate_limit_hit('t:many', 60, 1000); end loop;
  if (select hits from rate_limits where key = 't:many') = 50 then results := results || 'PASS counting is exact over repeated calls'::text; else failures := failures || 'FAIL count'::text; end if;

  begin perform rate_limit_hit('', 60, 3); failures := failures || 'FAIL empty key'::text; exception when sqlstate '22023' then results := results || 'PASS an empty key is refused'::text; end;
  begin perform rate_limit_hit('k', 0, 3); failures := failures || 'FAIL zero window'::text; exception when sqlstate '22023' then results := results || 'PASS a zero-length window is refused'::text; end;
  begin perform rate_limit_hit(repeat('x', 300), 60, 3); failures := failures || 'FAIL long key'::text; exception when sqlstate '22023' then results := results || 'PASS an oversized key is refused'::text; end;

  perform set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-4000-8000-0000000000aa', 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin perform rate_limit_hit('x', 60, 3); failures := failures || 'FAIL authenticated called limiter'::text; exception when insufficient_privilege then results := results || 'PASS signed-in users cannot call the limiter'::text; end;
  begin perform 1 from rate_limits; failures := failures || 'FAIL authenticated read counters'::text; exception when insufficient_privilege then results := results || 'PASS signed-in users cannot read the counters'::text; end;
  begin delete from rate_limits; failures := failures || 'FAIL authenticated reset counters'::text; exception when insufficient_privilege then results := results || 'PASS signed-in users cannot reset the counters'::text; end;
  reset role;
  set local role anon;
  begin perform rate_limit_hit('x', 60, 3); failures := failures || 'FAIL anon called limiter'::text; exception when insufficient_privilege then results := results || 'PASS anonymous visitors cannot call the limiter'::text; end;
  reset role;
  set local role service_role;
  begin perform rate_limit_hit('svc', 60, 3); results := results || 'PASS the server (service role) can call the limiter'::text; exception when others then failures := failures || ('FAIL service role ' || sqlerrm); end;
  reset role;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
