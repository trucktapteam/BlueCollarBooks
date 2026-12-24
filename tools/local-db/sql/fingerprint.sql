-- Schema fingerprint: one row per database object, (kind, key, value). Read-only catalog query; works on any database.
-- Values are hashes of definitions or strings of EFFECTIVE privileges (owner-independent), so the same query can be run on
-- production (read-only) and on the local test database and the two compared. No table data is read.
with r(name) as (values ('public'), ('anon'), ('authenticated'), ('service_role')),
rels as (select c.oid, c.relname, c.relkind from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S'))
select kind, key, value from (
  select 'table'::text as kind, c.relname::text as key,
         md5(coalesce((select string_agg(concat_ws('|', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull::text, pg_get_expr(d.adbin, d.adrelid), a.attidentity::text, a.attgenerated::text), ';' order by a.attnum)
                         from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '')
             || '|rls=' || c.relrowsecurity::text || '|force=' || c.relforcerowsecurity::text) as value
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p')
  union all
  select 'constraint', cl.relname || '.' || o.conname, md5(pg_get_constraintdef(o.oid))
    from pg_constraint o join pg_class cl on cl.oid = o.conrelid
   where o.connamespace = 'public'::regnamespace and o.contype <> 't' and cl.relkind in ('r','p')
  union all
  select 'index', indexname, md5(indexdef) from pg_indexes where schemaname = 'public'
  union all
  select 'trigger', c.relname || '.' || t.tgname, md5(pg_get_triggerdef(t.oid) || t.tgenabled::text)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
  union all
  select 'policy', tablename || '.' || policyname, md5(concat_ws('|', permissive, array_to_string(roles, ','), cmd, qual, with_check))
    from pg_policies where schemaname = 'public'
  union all
  select 'view', c.relname, md5(pg_get_viewdef(c.oid, true) || coalesce(c.reloptions::text, ''))
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v','m')
  union all
  select 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', md5(pg_get_functiondef(p.oid))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')
  union all
  select 'function_privileges', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         (select string_agg(r.name || '=' || has_function_privilege(r.name, p.oid, 'execute')::int::text, ',' order by r.name) from r)
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')
  union all
  select 'relation_privileges', x.relname,
         (select string_agg(r.name || '=' || (select string_agg(has_table_privilege(r.name, x.oid, pr)::int::text, '' order by pr)
                                                from unnest(array['delete','insert','maintain','references','select','trigger','truncate','update']) pr), ',' order by r.name) from r)
    from rels x where x.relkind in ('r','p','v','m')
  union all
  select 'sequence_privileges', x.relname,
         (select string_agg(r.name || '=' || (select string_agg(has_sequence_privilege(r.name, x.oid, pr)::int::text, '' order by pr) from unnest(array['select','update','usage']) pr), ',' order by r.name) from r)
    from rels x where x.relkind = 'S'
  union all
  select 'schema_privileges', n.nspname,
         (select string_agg(r.name || '=' || has_schema_privilege(r.name, n.oid, 'usage')::int::text || has_schema_privilege(r.name, n.oid, 'create')::int::text, ',' order by r.name) from r)
    from pg_namespace n where n.nspname in ('public', 'auth', 'extensions')
  union all
  select 'auth_function', 'auth.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', md5(pg_get_functiondef(p.oid))
    from pg_proc p where p.pronamespace = 'auth'::regnamespace and p.proname in ('uid', 'role', 'jwt', 'email')
  union all
  select 'auth_function_privileges', 'auth.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         (select string_agg(r.name || '=' || has_function_privilege(r.name, p.oid, 'execute')::int::text, ',' order by r.name) from r)
    from pg_proc p where p.pronamespace = 'auth'::regnamespace and p.proname in ('uid', 'role', 'jwt', 'email')
  union all
  select 'auth_users', 'columns',
         md5((select string_agg(concat_ws('|', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull::text, pg_get_expr(d.adbin, d.adrelid), a.attgenerated::text), ';' order by a.attnum)
                from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = 'auth.users'::regclass and a.attnum > 0 and not a.attisdropped))
  union all
  select 'auth_users', 'constraints',
         md5((select string_agg(o.conname || ':' || pg_get_constraintdef(o.oid), ';' order by o.conname) from pg_constraint o where o.conrelid = 'auth.users'::regclass and o.contype in ('p','u','c')))
  union all
  select 'role', ro.rolname, md5(concat_ws('|', ro.rolinherit, ro.rolcanlogin, ro.rolsuper, ro.rolbypassrls, ro.rolcreaterole, ro.rolcreatedb, ro.rolconfig::text))
    from pg_roles ro where ro.rolname in ('anon', 'authenticated', 'service_role')
) f
order by kind, key;
