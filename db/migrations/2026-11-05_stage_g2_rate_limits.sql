-- Stage G2: server-side rate limiting. Fixed-window counters in Postgres, one atomic call,
-- service role only (called by the api/ routes, never by browsers).

create table if not exists public.rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  primary key (key, window_start)
);

alter table public.rate_limits enable row level security;   -- no policies: nobody but the service role
revoke all on public.rate_limits from public, anon, authenticated;

-- Atomically counts one hit for `p_key` in the current fixed window and says whether it is allowed.
-- Returns {allowed boolean, remaining int, retry_after int (seconds)}.
create or replace function public.rate_limit_hit(p_key text, p_window_seconds integer, p_max_hits integer)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_start timestamptz;
  v_hits integer;
begin
  if p_key is null or length(p_key) = 0 or length(p_key) > 200 then raise exception 'bad rate limit key' using errcode = '22023'; end if;
  if p_window_seconds < 1 or p_window_seconds > 86400 or p_max_hits < 1 then raise exception 'bad rate limit params' using errcode = '22023'; end if;

  v_start := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);

  insert into public.rate_limits as r (key, window_start, hits) values (p_key, v_start, 1)
  on conflict (key, window_start) do update set hits = r.hits + 1
  returning r.hits into v_hits;

  -- opportunistic cleanup of old windows (cheap, bounded)
  if random() < 0.02 then
    delete from public.rate_limits where window_start < now() - interval '2 days';
  end if;

  return jsonb_build_object(
    'allowed', v_hits <= p_max_hits,
    'remaining', greatest(p_max_hits - v_hits, 0),
    'retry_after', case when v_hits <= p_max_hits then 0
                        else ceil(extract(epoch from (v_start + make_interval(secs => p_window_seconds) - now())))::int end
  );
end $$;

revoke all on function public.rate_limit_hit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer, integer) to service_role;
