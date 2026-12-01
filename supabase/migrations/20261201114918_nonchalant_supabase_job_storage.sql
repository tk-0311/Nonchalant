-- Nonchalant's durable internal state. Provider credentials remain in their
-- existing encrypted table; registry and caption operations still use user JWTs.
-- This RPC is callable only with the backend's Supabase secret/service-role key.
create schema if not exists nonchalant_private;
revoke all on schema nonchalant_private from public, anon, authenticated;
grant usage on schema nonchalant_private to service_role;

create table nonchalant_private.state_records (
  namespace text not null check (
    length(namespace) between 1 and 253
    and namespace ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
  ),
  key text not null check (length(key) between 1 and 1024),
  value jsonb not null,
  expires_at timestamptz,
  primary key (namespace, key)
);

create table nonchalant_private.job_index (
  namespace text not null check (
    length(namespace) between 1 and 253
    and namespace ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
  ),
  user_id uuid not null,
  job_id uuid not null,
  created_at timestamptz not null,
  primary key (namespace, user_id, job_id)
);
create index nonchalant_job_index_recent
  on nonchalant_private.job_index (namespace, user_id, created_at desc, job_id);

create table nonchalant_private.job_queue (
  namespace text not null check (
    length(namespace) between 1 and 253
    and namespace ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
  ),
  job_id uuid not null,
  created_at timestamptz not null,
  primary key (namespace, job_id)
);
create index nonchalant_job_queue_oldest
  on nonchalant_private.job_queue (namespace, created_at, job_id);

alter table nonchalant_private.state_records enable row level security;
alter table nonchalant_private.state_records force row level security;
alter table nonchalant_private.job_index enable row level security;
alter table nonchalant_private.job_index force row level security;
alter table nonchalant_private.job_queue enable row level security;
alter table nonchalant_private.job_queue force row level security;
revoke all on nonchalant_private.state_records,
  nonchalant_private.job_index, nonchalant_private.job_queue
  from public, anon, authenticated;
grant select, insert, update, delete on nonchalant_private.state_records,
  nonchalant_private.job_index, nonchalant_private.job_queue to service_role;

create function public.nonchalant_state(operation text, arguments jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_namespace text;
  v_key text;
  v_ttl bigint;
  v_window bigint;
  v_limit bigint;
  v_created bigint;
  v_number numeric;
  v_user uuid;
  v_job uuid;
  v_nx boolean := false;
  v_result jsonb;
  v_written boolean;
  v_count bigint;
  v_expires timestamptz;
  v_now timestamptz;
begin
  if jsonb_typeof(arguments) is distinct from 'object' then
    raise exception 'State arguments must be an object' using errcode = '22023';
  end if;
  if operation is null or operation not in (
    'get', 'set', 'compare_delete', 'compare_expire', 'index_job',
    'list_jobs', 'enqueue', 'dequeue', 'pending', 'rate_limit'
  ) then
    raise exception 'Unsupported state operation' using errcode = '22023';
  end if;

  v_namespace := arguments ->> 'namespace';
  if jsonb_typeof(arguments -> 'namespace') is distinct from 'string'
    or length(v_namespace) not between 1 and 253
    or v_namespace !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$' then
    raise exception 'Invalid state namespace' using errcode = '22023';
  end if;

  if operation in ('get', 'set', 'compare_delete', 'compare_expire', 'rate_limit') then
    v_key := arguments ->> 'key';
    if jsonb_typeof(arguments -> 'key') is distinct from 'string'
      or length(v_key) not between 1 and 1024 then
      raise exception 'Invalid state key' using errcode = '22023';
    end if;
  end if;
  if operation in ('set', 'compare_delete', 'compare_expire')
    and not (arguments ? 'value') then
    raise exception 'A state value is required' using errcode = '22023';
  end if;

  if operation in ('set', 'compare_expire') then
    if arguments -> 'ttl_ms' is null or arguments -> 'ttl_ms' = 'null'::jsonb then
      v_ttl := null;
    else
      if jsonb_typeof(arguments -> 'ttl_ms') is distinct from 'number' then
        raise exception 'Invalid state TTL' using errcode = '22023';
      end if;
      v_number := (arguments ->> 'ttl_ms')::numeric;
      if v_number < 0 or v_number > 9007199254740991 or trunc(v_number) <> v_number then
        raise exception 'Invalid state TTL' using errcode = '22023';
      end if;
      v_ttl := nullif(v_number::bigint, 0);
    end if;
    if operation = 'compare_expire' and v_ttl is null then
      raise exception 'A positive state TTL is required' using errcode = '22023';
    end if;
  end if;
  if operation = 'set' and arguments ? 'nx' then
    if jsonb_typeof(arguments -> 'nx') is distinct from 'boolean' then
      raise exception 'Invalid state NX flag' using errcode = '22023';
    end if;
    v_nx := (arguments ->> 'nx')::boolean;
  end if;

  if operation in ('list_jobs', 'pending', 'rate_limit') then
    if not (arguments ? 'limit') and operation <> 'rate_limit' then
      v_limit := case when operation = 'list_jobs' then 50 else 10 end;
    else
      if jsonb_typeof(arguments -> 'limit') is distinct from 'number' then
        raise exception 'Invalid state limit' using errcode = '22023';
      end if;
      v_number := (arguments ->> 'limit')::numeric;
      if v_number < 1 or v_number > 9007199254740991 or trunc(v_number) <> v_number then
        raise exception 'Invalid state limit' using errcode = '22023';
      end if;
      v_limit := v_number::bigint;
    end if;
  end if;
  if operation = 'rate_limit' then
    if jsonb_typeof(arguments -> 'window_ms') is distinct from 'number' then
      raise exception 'Invalid rate-limit window' using errcode = '22023';
    end if;
    v_number := (arguments ->> 'window_ms')::numeric;
    if v_number < 1 or v_number > 9007199254740991 or trunc(v_number) <> v_number then
      raise exception 'Invalid rate-limit window' using errcode = '22023';
    end if;
    v_window := v_number::bigint;
  end if;

  if operation in ('index_job', 'list_jobs') then
    if jsonb_typeof(arguments -> 'user_id') is distinct from 'string' then
      raise exception 'Invalid state user UUID' using errcode = '22023';
    end if;
    begin
      v_user := (arguments ->> 'user_id')::uuid;
    exception when invalid_text_representation then
      raise exception 'Invalid state user UUID' using errcode = '22023';
    end;
  end if;
  if operation in ('index_job', 'enqueue', 'dequeue') then
    if jsonb_typeof(arguments -> 'job_id') is distinct from 'string' then
      raise exception 'Invalid state job UUID' using errcode = '22023';
    end if;
    begin
      v_job := (arguments ->> 'job_id')::uuid;
    exception when invalid_text_representation then
      raise exception 'Invalid state job UUID' using errcode = '22023';
    end;
  end if;
  if operation in ('index_job', 'enqueue') then
    if jsonb_typeof(arguments -> 'created_ms') is distinct from 'number' then
      raise exception 'Invalid state creation time' using errcode = '22023';
    end if;
    v_number := (arguments ->> 'created_ms')::numeric;
    if v_number < 0 or v_number > 9007199254740991 or trunc(v_number) <> v_number then
      raise exception 'Invalid state creation time' using errcode = '22023';
    end if;
    v_created := v_number::bigint;
  end if;

  case operation
    when 'get' then
      select r.value into v_result from nonchalant_private.state_records r
      where r.namespace = v_namespace and r.key = v_key
        and (r.expires_at is null or r.expires_at > clock_timestamp());
      return coalesce(v_result, 'null'::jsonb);
    when 'set' then
      insert into nonchalant_private.state_records as existing
        (namespace, key, value, expires_at)
      values (
        v_namespace, v_key, arguments -> 'value',
        case when v_ttl is null then null
          else clock_timestamp() + v_ttl * interval '1 millisecond' end
      )
      on conflict (namespace, key) do update set
        value = excluded.value,
        expires_at = case when v_ttl is null then null
          else clock_timestamp() + v_ttl * interval '1 millisecond' end
      where not v_nx or (
        existing.expires_at is not null and existing.expires_at <= clock_timestamp()
      )
      returning true into v_written;
      return to_jsonb(coalesce(v_written, false));
    when 'compare_delete' then
      delete from nonchalant_private.state_records r
      where r.namespace = v_namespace and r.key = v_key
        and r.value = arguments -> 'value';
      return 'null'::jsonb;
    when 'compare_expire' then
      update nonchalant_private.state_records r
      set expires_at = clock_timestamp() + v_ttl * interval '1 millisecond'
      where r.namespace = v_namespace and r.key = v_key
        and r.value = arguments -> 'value' and r.expires_at > clock_timestamp();
      return to_jsonb(found);
    when 'index_job' then
      insert into nonchalant_private.job_index (namespace, user_id, job_id, created_at)
      values (v_namespace, v_user, v_job, to_timestamp(v_created::double precision / 1000))
      on conflict (namespace, user_id, job_id) do nothing;
      return 'null'::jsonb;
    when 'list_jobs' then
      select coalesce(jsonb_agg(j.job_id order by j.created_at desc, j.job_id), '[]'::jsonb)
      into v_result from (
        select i.job_id, i.created_at from nonchalant_private.job_index i
        where i.namespace = v_namespace and i.user_id = v_user
        order by i.created_at desc, i.job_id limit v_limit
      ) j;
      return v_result;
    when 'enqueue' then
      insert into nonchalant_private.job_queue (namespace, job_id, created_at)
      values (v_namespace, v_job, to_timestamp(v_created::double precision / 1000))
      on conflict (namespace, job_id) do nothing;
      return 'null'::jsonb;
    when 'dequeue' then
      delete from nonchalant_private.job_queue q
      where q.namespace = v_namespace and q.job_id = v_job;
      return 'null'::jsonb;
    when 'pending' then
      select coalesce(jsonb_agg(j.job_id order by j.created_at, j.job_id), '[]'::jsonb)
      into v_result from (
        select q.job_id, q.created_at from nonchalant_private.job_queue q
        where q.namespace = v_namespace
        order by q.created_at, q.job_id limit v_limit
      ) j;
      return v_result;
    when 'rate_limit' then
      -- A row lock covers the counter and expiry decision together. The clock is
      -- read after acquiring it, so lock contention cannot extend an old window.
      loop
        insert into nonchalant_private.state_records (namespace, key, value)
        values (v_namespace, v_key, '0'::jsonb)
        on conflict (namespace, key) do nothing;
        select r.value, r.expires_at into v_result, v_expires
        from nonchalant_private.state_records r
        where r.namespace = v_namespace and r.key = v_key for update;
        exit when found;
      end loop;
      v_now := clock_timestamp();
      if v_expires is not null and v_expires > v_now then
        if jsonb_typeof(v_result) is distinct from 'number' then
          raise exception 'Invalid rate-limit counter' using errcode = '22023';
        end if;
        v_number := v_result::text::numeric;
        if v_number < 0 or v_number >= 9223372036854775807 or trunc(v_number) <> v_number then
          raise exception 'Invalid rate-limit counter' using errcode = '22023';
        end if;
        v_count := v_number::bigint + 1;
      else
        v_count := 1;
        v_expires := v_now + v_window * interval '1 millisecond';
      end if;
      update nonchalant_private.state_records r
      set value = to_jsonb(v_count), expires_at = v_expires
      where r.namespace = v_namespace and r.key = v_key;
      return to_jsonb(v_count <= v_limit);
  end case;
end;
$$;

revoke all on function public.nonchalant_state(text, jsonb) from public, anon, authenticated;
grant execute on function public.nonchalant_state(text, jsonb) to service_role;

comment on function public.nonchalant_state(text, jsonb) is
  'Backend-only atomic job state, queues, leases and rate limits. SECURITY INVOKER; client execution is revoked.';
comment on table nonchalant_private.state_records is
  'Private Nonchalant job records and expiring execution leases/counters. Provider keys are not stored here.';
