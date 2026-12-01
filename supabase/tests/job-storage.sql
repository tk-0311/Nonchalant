-- Run as database administrator after the job-storage migration.
-- All operations use a unique synthetic namespace and a rollback subtransaction.
do $$
declare
  ns text := 'test-nonchalant-' || gen_random_uuid()::text;
  other_ns text;
  u uuid := '11111111-1111-4111-8111-111111111111';
  other_user uuid := '22222222-2222-4222-8222-222222222222';
  j1 uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  j2 uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  j3 uuid := 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  result jsonb;
  before_expiry timestamptz;
  after_expiry timestamptz;
  i integer;
begin
  other_ns := ns || '-other';
  if has_function_privilege('anon', 'public.nonchalant_state(text,jsonb)', 'EXECUTE')
    or has_function_privilege('authenticated', 'public.nonchalant_state(text,jsonb)', 'EXECUTE') then
    raise exception 'Public clients can execute the state RPC';
  end if;
  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'nonchalant_private'
      and c.relname in ('state_records', 'job_index', 'job_queue')
      and (not c.relrowsecurity or not c.relforcerowsecurity)
  ) then raise exception 'Private state tables require forced RLS'; end if;

  begin
    execute 'set local role service_role';
    result := public.nonchalant_state('get', jsonb_build_object('namespace', ns, 'key', 'missing'));
    if result is distinct from 'null'::jsonb then raise exception 'Missing key did not return null'; end if;

    result := public.nonchalant_state('set', jsonb_build_object('namespace', ns, 'key', 'record', 'value', jsonb_build_object('answer',42), 'nx',true));
    if result is distinct from 'true'::jsonb then raise exception 'Initial NX write failed'; end if;
    result := public.nonchalant_state('set', jsonb_build_object('namespace', ns, 'key', 'record', 'value', 'wrong', 'nx',true));
    if result is distinct from 'false'::jsonb then raise exception 'NX replaced an existing value'; end if;
    result := public.nonchalant_state('get', jsonb_build_object('namespace', ns, 'key', 'record'));
    if result is distinct from '{"answer":42}'::jsonb then raise exception 'JSON value roundtrip failed'; end if;
    result := public.nonchalant_state('get', jsonb_build_object('namespace', other_ns, 'key', 'record'));
    if result is distinct from 'null'::jsonb then raise exception 'State crossed a namespace boundary'; end if;

    perform public.nonchalant_state('compare_delete', jsonb_build_object('namespace', ns, 'key', 'record', 'value', 'wrong'));
    result := public.nonchalant_state('get', jsonb_build_object('namespace', ns, 'key', 'record'));
    if result is distinct from '{"answer":42}'::jsonb then raise exception 'Wrong owner deleted a value'; end if;
    perform public.nonchalant_state('compare_delete', jsonb_build_object('namespace', ns, 'key', 'record', 'value', jsonb_build_object('answer',42)));
    result := public.nonchalant_state('get', jsonb_build_object('namespace', ns, 'key', 'record'));
    if result is distinct from 'null'::jsonb then raise exception 'Matching owner could not delete a value'; end if;

    perform public.nonchalant_state('set', jsonb_build_object('namespace', ns, 'key', 'lease', 'value', 'owner', 'ttl_ms',10000));
    result := public.nonchalant_state('compare_expire', jsonb_build_object('namespace', ns, 'key', 'lease', 'value', 'wrong', 'ttl_ms',20000));
    if result is distinct from 'false'::jsonb then raise exception 'Wrong owner renewed a lease'; end if;
    result := public.nonchalant_state('compare_expire', jsonb_build_object('namespace', ns, 'key', 'lease', 'value', 'owner', 'ttl_ms',20000));
    if result is distinct from 'true'::jsonb then raise exception 'Matching owner could not renew a lease'; end if;
    update nonchalant_private.state_records set expires_at = clock_timestamp() - interval '1 second'
    where namespace = ns and key = 'lease';
    result := public.nonchalant_state('get', jsonb_build_object('namespace', ns, 'key', 'lease'));
    if result is distinct from 'null'::jsonb then raise exception 'Expired lease remained visible'; end if;
    result := public.nonchalant_state('compare_expire', jsonb_build_object('namespace', ns, 'key', 'lease', 'value', 'owner', 'ttl_ms',10000));
    if result is distinct from 'false'::jsonb then raise exception 'Expired lease was renewed'; end if;
    result := public.nonchalant_state('set', jsonb_build_object('namespace', ns, 'key', 'lease', 'value', 'new-owner', 'nx',true,'ttl_ms',10000));
    if result is distinct from 'true'::jsonb then raise exception 'NX could not replace an expired lease'; end if;
    perform public.nonchalant_state('set', jsonb_build_object('namespace', ns, 'key', 'lease', 'value', 'persistent', 'ttl_ms',0));
    select expires_at into after_expiry from nonchalant_private.state_records where namespace = ns and key = 'lease';
    if after_expiry is not null then raise exception 'TTL zero did not remove expiry'; end if;

    perform public.nonchalant_state('index_job', jsonb_build_object('namespace',ns,'user_id',u,'job_id',j1,'created_ms',1000));
    perform public.nonchalant_state('index_job', jsonb_build_object('namespace',ns,'user_id',u,'job_id',j2,'created_ms',2000));
    perform public.nonchalant_state('index_job', jsonb_build_object('namespace',ns,'user_id',other_user,'job_id',j3,'created_ms',3000));
    perform public.nonchalant_state('index_job', jsonb_build_object('namespace',other_ns,'user_id',u,'job_id',j3,'created_ms',3000));
    result := public.nonchalant_state('list_jobs', jsonb_build_object('namespace',ns,'user_id',u,'limit',1));
    if result is distinct from jsonb_build_array(j2) then raise exception 'Job listing order/limit/ownership failed'; end if;
    result := public.nonchalant_state('list_jobs', jsonb_build_object('namespace',ns,'user_id',u));
    if result is distinct from jsonb_build_array(j2,j1) then raise exception 'Job listing crossed user or namespace boundaries'; end if;

    perform public.nonchalant_state('enqueue', jsonb_build_object('namespace',ns,'job_id',j1,'created_ms',1000));
    perform public.nonchalant_state('enqueue', jsonb_build_object('namespace',ns,'job_id',j2,'created_ms',2000));
    perform public.nonchalant_state('enqueue', jsonb_build_object('namespace',ns,'job_id',j1,'created_ms',3000));
    perform public.nonchalant_state('enqueue', jsonb_build_object('namespace',other_ns,'job_id',j3,'created_ms',0));
    result := public.nonchalant_state('pending', jsonb_build_object('namespace',ns,'limit',1));
    if result is distinct from jsonb_build_array(j1) then raise exception 'Queue order/limit/NX preservation failed'; end if;
    perform public.nonchalant_state('dequeue', jsonb_build_object('namespace',ns,'job_id',j1));
    result := public.nonchalant_state('pending', jsonb_build_object('namespace',ns));
    if result is distinct from jsonb_build_array(j2) then raise exception 'Queue deletion or namespace isolation failed'; end if;

    for i in 1..3 loop
      result := public.nonchalant_state('rate_limit', jsonb_build_object('namespace',ns,'key','rate','limit',2,'window_ms',60000));
      if result is distinct from to_jsonb(i <= 2) then raise exception 'Fixed-window rate count failed'; end if;
      select expires_at into after_expiry from nonchalant_private.state_records where namespace = ns and key = 'rate';
      if i > 1 and after_expiry is distinct from before_expiry then raise exception 'Rate-limit window was extended'; end if;
      before_expiry := after_expiry;
    end loop;
    update nonchalant_private.state_records set expires_at = clock_timestamp() - interval '1 second'
    where namespace = ns and key = 'rate';
    result := public.nonchalant_state('rate_limit', jsonb_build_object('namespace',ns,'key','rate','limit',2,'window_ms',60000));
    if result is distinct from 'true'::jsonb then raise exception 'Expired rate-limit window did not reset'; end if;

    begin
      perform public.nonchalant_state('get', '{"namespace":"bad namespace","key":"x"}'::jsonb);
      raise exception 'Invalid namespace was accepted';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform public.nonchalant_state('set', jsonb_build_object('namespace',ns,'key','x','value',1,'ttl_ms',-1));
      raise exception 'Negative TTL was accepted';
    exception when invalid_parameter_value then null;
    end;

    execute 'set local role authenticated';
    begin
      perform public.nonchalant_state('pending', jsonb_build_object('namespace',ns));
      raise exception 'Authenticated client executed backend state RPC';
    exception when insufficient_privilege then null;
    end;
    begin
      perform 1 from nonchalant_private.state_records;
      raise exception 'Authenticated client read private state';
    exception when insufficient_privilege then null;
    end;
    execute 'set local role anon';
    begin
      perform public.nonchalant_state('get', jsonb_build_object('namespace',ns,'key','lease'));
      raise exception 'Anonymous client executed backend state RPC';
    exception when insufficient_privilege then null;
    end;
    begin
      perform 1 from nonchalant_private.job_queue;
      raise exception 'Anonymous client read private queue';
    exception when insufficient_privilege then null;
    end;

    raise exception using errcode = 'PZ002', message = 'Nonchalant job-storage checks passed; rolling back test writes';
  exception when sqlstate 'PZ002' then null;
  end;

  if exists (select 1 from nonchalant_private.state_records where namespace in (ns,other_ns))
    or exists (select 1 from nonchalant_private.job_index where namespace in (ns,other_ns))
    or exists (select 1 from nonchalant_private.job_queue where namespace in (ns,other_ns)) then
    raise exception 'Job-storage integration test writes were not rolled back';
  end if;
end;
$$;
