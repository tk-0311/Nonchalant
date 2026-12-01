-- Integration checks for the migrated Funnybone registry. Run as database admin.
-- Test writes use an exception subtransaction and are always rolled back.
do $$
declare
  admin_id uuid;
  regular_id uuid;
  test_provider bigint;
  affected integer;
  original_created_at timestamptz;
  original_created_by uuid;
  observed_actor uuid;
  observed_created_at timestamptz;
  observed_created_by uuid;
  observed_adapter text;
  observed_url text;
begin
  select a.profile_id into admin_id
  from llm_registry_private.admins a
  join auth.users u on u.id = a.profile_id
  join public.profiles p on p.id = u.id
  where p.is_superadmin is true order by a.profile_id limit 1;
  select u.id into regular_id from auth.users u
  join public.profiles p on p.id = u.id
  where p.is_superadmin is not true
    and not exists (select 1 from llm_registry_private.admins a where a.profile_id = u.id)
  order by u.id limit 1;
  select id, created_datetime_utc, created_by_user_id
  into test_provider, original_created_at, original_created_by
  from public.llm_providers order by id limit 1;
  if admin_id is null or regular_id is null or test_provider is null then
    raise exception 'Checks require a registry superadmin, regular user and provider';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.llm_providers'::regclass) then
    raise exception 'Provider registry RLS is disabled';
  end if;

  begin
    perform set_config('request.jwt.claim.sub', admin_id::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', admin_id, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    update public.llm_providers
    set api_adapter = 'openai_compatible', api_base_url = 'https://api.groq.com/openai/v1',
        modified_by_user_id = regular_id
    where id = test_provider;
    get diagnostics affected = row_count;
    if affected <> 1 then raise exception 'Registry admin cannot edit API settings'; end if;
    select api_adapter, api_base_url, modified_by_user_id, created_datetime_utc, created_by_user_id
    into observed_adapter, observed_url, observed_actor, observed_created_at, observed_created_by
    from public.llm_providers where id = test_provider;
    if observed_adapter is distinct from 'openai_compatible'
      or observed_url is distinct from 'https://api.groq.com/openai/v1'
      or observed_actor is distinct from admin_id
      or observed_created_at is distinct from original_created_at
      or observed_created_by is distinct from original_created_by then
      raise exception 'Provider settings roundtrip or audit preservation failed';
    end if;

    begin
      update public.llm_providers set api_adapter = 'unsupported', api_base_url = null where id = test_provider;
      raise exception 'Registry accepts an unsupported API format';
    exception when check_violation then null;
    end;
    begin
      update public.llm_providers set api_adapter = null, api_base_url = 'https://api.groq.com/openai/v1' where id = test_provider;
      raise exception 'Registry accepts a URL without an API format';
    exception when check_violation then null;
    end;
    begin
      update public.llm_providers set api_adapter = 'openai_compatible', api_base_url = null where id = test_provider;
      raise exception 'Compatible API format accepts a missing endpoint';
    exception when check_violation then null;
    end;
    begin
      update public.llm_providers set api_adapter = 'openai_compatible', api_base_url = 'http://api.groq.com/openai/v1' where id = test_provider;
      raise exception 'Compatible API format accepts an insecure endpoint';
    exception when check_violation then null;
    end;
    begin
      update public.llm_providers set api_adapter = 'openai_compatible', api_base_url = 'https://' || repeat('x', 501) where id = test_provider;
      raise exception 'Compatible API format accepts an oversized endpoint';
    exception when check_violation then null;
    end;
    begin
      update public.llm_providers set api_adapter = 'openai', api_base_url = 'https://api.groq.com/openai/v1' where id = test_provider;
      raise exception 'Built-in API format accepts a custom endpoint';
    exception when check_violation then null;
    end;
    update public.llm_providers set api_adapter = 'gemini', api_base_url = null where id = test_provider;
    update public.llm_providers set api_adapter = null, api_base_url = null where id = test_provider;

    perform set_config('request.jwt.claim.sub', regular_id::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', regular_id, 'role', 'authenticated')::text, true);
    update public.llm_providers set api_adapter = 'openai', api_base_url = null where id = test_provider;
    get diagnostics affected = row_count;
    if affected <> 0 then raise exception 'Regular user can change provider API settings'; end if;

    execute 'set local role anon';
    begin
      update public.llm_providers set api_adapter = 'openai', api_base_url = null where id = test_provider;
      get diagnostics affected = row_count;
      if affected <> 0 then raise exception 'Anonymous caller can change provider API settings'; end if;
    exception when insufficient_privilege then null;
    end;

    raise exception using errcode = 'PZ001', message = 'Provider API settings checks passed; rolling back test writes';
  exception when sqlstate 'PZ001' then null;
  end;
end;
$$;
