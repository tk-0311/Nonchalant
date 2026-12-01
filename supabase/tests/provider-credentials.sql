-- Integration check for an already migrated Funnybone database.
-- Run as the database administrator. The exception subtransaction rolls back
-- every test write, including changes to an existing credential record.
do $$
declare
  admin_id uuid;
  regular_id uuid;
  test_provider bigint;
  affected integer;
  read_envelope text;
  audit_user uuid;
  test_envelope constant text := 'v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
begin
  select u.id into admin_id from auth.users u
  join public.profiles p on p.id = u.id
  where p.is_superadmin is true order by u.id limit 1;
  select u.id into regular_id from auth.users u
  join public.profiles p on p.id = u.id
  where p.is_superadmin is not true order by u.id limit 1;
  select id into test_provider from public.llm_providers order by id limit 1;
  if admin_id is null or regular_id is null or test_provider is null then
    raise exception 'Integration check requires a superadmin, regular user and provider';
  end if;

  begin
    perform set_config('request.jwt.claim.sub', admin_id::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', admin_id, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';

    insert into public.nonchalant_provider_credentials
      (provider_id, adapter, base_url, envelope, last4, updated_by)
    values (test_provider, 'openai', null, test_envelope, 'TEST', regular_id)
    on conflict (provider_id) do update set
      adapter = excluded.adapter, base_url = excluded.base_url,
      envelope = excluded.envelope, last4 = excluded.last4,
      updated_by = excluded.updated_by;

    select envelope, updated_by into read_envelope, audit_user
    from public.nonchalant_provider_credentials where provider_id = test_provider;
    if read_envelope is distinct from test_envelope or audit_user is distinct from admin_id then
      raise exception 'Superadmin ciphertext roundtrip or audit stamping failed';
    end if;
    update public.nonchalant_provider_credentials set last4 = 'NEXT'
    where provider_id = test_provider;
    get diagnostics affected = row_count;
    if affected <> 1 then raise exception 'Superadmin credential rotation failed'; end if;

    perform set_config('request.jwt.claim.sub', regular_id::text, true);
    perform set_config('request.jwt.claims', json_build_object('sub', regular_id, 'role', 'authenticated')::text, true);
    select count(*) into affected from public.nonchalant_provider_credentials;
    if affected <> 0 then raise exception 'Regular user can read provider credentials'; end if;

    begin
      insert into public.nonchalant_provider_credentials
        (provider_id, adapter, envelope, last4)
      values (test_provider, 'openai', test_envelope, 'FAIL')
      on conflict (provider_id) do update set last4 = excluded.last4;
      raise exception 'Regular user can save provider credentials';
    exception when insufficient_privilege then null;
    end;

    update public.nonchalant_provider_credentials set last4 = 'FAIL';
    get diagnostics affected = row_count;
    if affected <> 0 then raise exception 'Regular user can update provider credentials'; end if;
    delete from public.nonchalant_provider_credentials;
    get diagnostics affected = row_count;
    if affected <> 0 then raise exception 'Regular user can delete provider credentials'; end if;

    begin
      update public.profiles set is_superadmin = true where id = regular_id;
      raise exception 'Regular user can promote themselves to superadmin';
    exception when insufficient_privilege then null;
    end;
    begin
      insert into public.profiles (id, is_superadmin) values (regular_id, true);
      raise exception 'Regular user can insert a superadmin profile';
    exception when insufficient_privilege then null;
    end;

    execute 'set local role anon';
    begin
      perform 1 from public.nonchalant_provider_credentials;
      raise exception 'Anonymous caller can read provider credentials';
    exception when insufficient_privilege then null;
    end;

    raise exception using errcode = 'PZ001', message = 'Nonchalant credential access checks passed; rolling back test writes';
  exception when sqlstate 'PZ001' then
    null;
  end;
end;
$$;
