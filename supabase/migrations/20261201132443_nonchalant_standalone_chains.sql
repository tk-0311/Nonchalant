-- Standalone, revisioned chain recipes. Execution history remains in the existing
-- owner-scoped Nonchalant job store; accepted jobs snapshot these definitions.
create table public.nonchalant_chains (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 160),
  description text not null default '' check (char_length(description) <= 2000),
  revision integer not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid not null default auth.uid() references public.profiles(id),
  updated_by uuid not null default auth.uid() references public.profiles(id)
);
create index nonchalant_chains_updated_at_idx on public.nonchalant_chains(updated_at desc, id);
create index nonchalant_chains_created_by_idx on public.nonchalant_chains(created_by);
create index nonchalant_chains_updated_by_idx on public.nonchalant_chains(updated_by);

create table public.nonchalant_chain_steps (
  id uuid primary key,
  chain_id uuid not null references public.nonchalant_chains(id) on delete cascade,
  position integer not null check (position between 0 and 19),
  name text not null check (char_length(btrim(name)) between 1 and 160),
  model_id bigint not null references public.llm_models(id),
  system_prompt text not null default '',
  user_prompt text not null default '',
  input_mode text not null check (input_mode in ('text', 'image')),
  output_format text not null check (output_format in ('text', 'json')),
  purpose text not null check (purpose in ('general', 'image_description')),
  description_policy text not null check (description_policy in ('always', 'if_missing', 'saved_only')),
  temperature numeric check (temperature between 0 and 2),
  unique (chain_id, position),
  check (char_length(system_prompt) + char_length(user_prompt) <= 64000 and btrim(system_prompt || user_prompt) <> ''),
  check ((purpose = 'general' and description_policy = 'always') or
         (purpose = 'image_description' and input_mode = 'image' and output_format = 'text'))
);
create index nonchalant_chain_steps_model_id_idx on public.nonchalant_chain_steps(model_id);

alter table public.nonchalant_chains enable row level security;
alter table public.nonchalant_chains force row level security;
alter table public.nonchalant_chain_steps enable row level security;
alter table public.nonchalant_chain_steps force row level security;
revoke all on public.nonchalant_chains, public.nonchalant_chain_steps from public, anon, authenticated;
grant select, insert, update on public.nonchalant_chains to authenticated;
grant select, insert, delete on public.nonchalant_chain_steps to authenticated;

create policy nonchalant_chains_superadmin on public.nonchalant_chains
for all to authenticated
using (exists (select 1 from public.profiles where id = (select auth.uid()) and is_superadmin is true))
with check (exists (select 1 from public.profiles where id = (select auth.uid()) and is_superadmin is true));
create policy nonchalant_chain_steps_superadmin on public.nonchalant_chain_steps
for all to authenticated
using (exists (select 1 from public.profiles where id = (select auth.uid()) and is_superadmin is true))
with check (exists (select 1 from public.profiles where id = (select auth.uid()) and is_superadmin is true));

create function nonchalant_private.stamp_chain_metadata()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := clock_timestamp();
    new.created_by := auth.uid();
    new.revision := 1;
  else
    new.id := old.id;
    new.created_at := old.created_at;
    new.created_by := old.created_by;
    new.revision := old.revision + 1;
  end if;
  new.updated_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end;
$$;
revoke all on function nonchalant_private.stamp_chain_metadata() from public, anon, authenticated;
create trigger nonchalant_stamp_chain_metadata before insert or update on public.nonchalant_chains
for each row execute function nonchalant_private.stamp_chain_metadata();

-- Direct authorized step edits also advance the parent revision. The atomic RPC
-- suppresses these extra touches while it replaces a complete recipe, so one
-- RPC save still creates exactly one revision.
create function nonchalant_private.touch_chain_from_step()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare chain_uuid uuid;
begin
  if tg_op = 'DELETE' then chain_uuid := old.chain_id; else chain_uuid := new.chain_id; end if;
  if current_setting('nonchalant.chain_save_id', true) is distinct from chain_uuid::text then
    update public.nonchalant_chains set updated_at = clock_timestamp() where id = chain_uuid;
  end if;
  return null;
end;
$$;
revoke all on function nonchalant_private.touch_chain_from_step() from public, anon, authenticated;
create trigger nonchalant_touch_chain_from_step after insert or delete on public.nonchalant_chain_steps
for each row execute function nonchalant_private.touch_chain_from_step();

-- Catch empty, excessive or gapped recipes even when a workspace administrator
-- uses the Data API directly instead of the atomic save function.
create function nonchalant_private.check_chain_step_count()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  chain_uuid uuid;
  step_count integer;
  highest integer;
begin
  if tg_table_name = 'nonchalant_chains' then chain_uuid := new.id;
  elsif tg_op = 'DELETE' then chain_uuid := old.chain_id;
  else chain_uuid := new.chain_id;
  end if;
  if not exists (select 1 from public.nonchalant_chains where id = chain_uuid) then return null; end if;
  select count(*), max(position) into step_count, highest from public.nonchalant_chain_steps where chain_id = chain_uuid;
  if step_count not between 1 and 20 or highest <> step_count - 1 then
    raise exception using errcode = '23514', message = 'A chain requires 1 to 20 contiguous ordered steps';
  end if;
  return null;
end;
$$;
revoke all on function nonchalant_private.check_chain_step_count() from public, anon, authenticated;
create constraint trigger nonchalant_chain_has_steps after insert or update on public.nonchalant_chains
 deferrable initially deferred for each row execute function nonchalant_private.check_chain_step_count();
create constraint trigger nonchalant_chain_steps_complete after insert or delete on public.nonchalant_chain_steps
 deferrable initially deferred for each row execute function nonchalant_private.check_chain_step_count();

create function public.nonchalant_save_chain(p_id uuid, p_expected_revision integer, p_definition jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  chain_uuid uuid;
  current_revision integer;
  step jsonb;
  ordinal integer := 0;
  prompt text;
  placeholder text;
  model_temperature boolean;
  result jsonb;
  previous_guard text := current_setting('nonchalant.chain_save_id', true);
begin
  if auth.uid() is null or not exists (select 1 from public.profiles where id = auth.uid() and is_superadmin is true) then
    raise exception using errcode = '42501', message = 'Workspace superadmin access is required';
  end if;
  set constraints public.nonchalant_chain_has_steps, public.nonchalant_chain_steps_complete deferred;
  if jsonb_typeof(p_definition) is distinct from 'object'
    or not (p_definition ?& array['name', 'description', 'steps'])
    or exists (select 1 from jsonb_object_keys(p_definition) as key where key not in ('name', 'description', 'steps'))
    or jsonb_typeof(p_definition->'name') is distinct from 'string'
    or char_length(btrim(p_definition->>'name')) not between 1 and 160
    or jsonb_typeof(p_definition->'description') is distinct from 'string'
    or char_length(p_definition->>'description') > 2000
    or jsonb_typeof(p_definition->'steps') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Invalid chain definition';
  end if;
  if jsonb_array_length(p_definition->'steps') not between 1 and 20 then
    raise exception using errcode = '22023', message = 'A chain requires 1 to 20 steps';
  end if;
  if p_id is null then
    if p_expected_revision is not null then raise exception using errcode = '22023', message = 'New chains have no expected revision'; end if;
    insert into public.nonchalant_chains(name, description)
    values (btrim(p_definition->>'name'), p_definition->>'description') returning id into chain_uuid;
  else
    if p_expected_revision is null or p_expected_revision < 1 then raise exception using errcode = '22023', message = 'A current revision is required'; end if;
    select revision into current_revision from public.nonchalant_chains where id = p_id for update;
    if not found then raise exception using errcode = 'P0002', message = 'NONCHALANT_CHAIN_NOT_FOUND'; end if;
    if current_revision <> p_expected_revision then raise exception using errcode = 'P0001', message = 'NONCHALANT_CHAIN_STALE'; end if;
    update public.nonchalant_chains set name = btrim(p_definition->>'name'), description = p_definition->>'description' where id = p_id;
    chain_uuid := p_id;
    perform set_config('nonchalant.chain_save_id', chain_uuid::text, true);
    delete from public.nonchalant_chain_steps where chain_id = chain_uuid;
  end if;
  perform set_config('nonchalant.chain_save_id', chain_uuid::text, true);
  for step in select value from jsonb_array_elements(p_definition->'steps') loop
    if jsonb_typeof(step) is distinct from 'object'
      or not (step ?& array['id','name','modelId','systemPrompt','userPrompt','inputMode','outputFormat','purpose','descriptionPolicy','temperature'])
      or exists (select 1 from jsonb_object_keys(step) as key where key not in ('id','name','modelId','systemPrompt','userPrompt','inputMode','outputFormat','purpose','descriptionPolicy','temperature'))
      or jsonb_typeof(step->'id') is distinct from 'string'
      or (step->>'id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      or jsonb_typeof(step->'name') is distinct from 'string'
      or jsonb_typeof(step->'modelId') is distinct from 'number'
      or jsonb_typeof(step->'systemPrompt') is distinct from 'string'
      or jsonb_typeof(step->'userPrompt') is distinct from 'string'
      or jsonb_typeof(step->'inputMode') is distinct from 'string'
      or jsonb_typeof(step->'outputFormat') is distinct from 'string'
      or jsonb_typeof(step->'purpose') is distinct from 'string'
      or jsonb_typeof(step->'descriptionPolicy') is distinct from 'string'
      or (jsonb_typeof(step->'temperature') not in ('number','null')) then
      raise exception using errcode = '22023', message = 'Invalid chain step';
    end if;
    foreach prompt in array array[step->>'systemPrompt', step->>'userPrompt'] loop
      for placeholder in select btrim(matches[1]) from regexp_matches(prompt, '\{\{([^{}]+)\}\}', 'g') as matches loop
        if placeholder in ('var:constructor','var:prototype') then
          raise exception using errcode = '22023', message = 'Unsupported template variable name';
        end if;
        if placeholder !~ '^(input|previous|image_description|additional_context|var:[A-Za-z][A-Za-z0-9_]{0,63})$' then
          if placeholder !~ '^step:[1-9][0-9]*$' or char_length(placeholder) > 10 then
            raise exception using errcode = '22023', message = 'Unsupported template placeholder';
          end if;
          if substring(placeholder from 6)::integer > ordinal then
            raise exception using errcode = '22023', message = 'Template refers to an unavailable earlier step';
          end if;
        end if;
      end loop;
      if regexp_replace(prompt, '\{\{([^{}]+)\}\}', '', 'g') ~ '(\{\{|\}\})' then
        raise exception using errcode = '22023', message = 'Incomplete template placeholder';
      end if;
    end loop;
    select is_temperature_supported into model_temperature from public.llm_models where id = (step->>'modelId')::bigint;
    if not found then raise exception using errcode = '23503', message = 'The selected model is unavailable'; end if;
    if step->'temperature' <> 'null'::jsonb and model_temperature is not true then
      raise exception using errcode = '22023', message = 'The selected model does not support temperature';
    end if;
    insert into public.nonchalant_chain_steps
      (id,chain_id,position,name,model_id,system_prompt,user_prompt,input_mode,output_format,purpose,description_policy,temperature)
    values ((step->>'id')::uuid,chain_uuid,ordinal,btrim(step->>'name'),(step->>'modelId')::bigint,step->>'systemPrompt',step->>'userPrompt',
      step->>'inputMode',step->>'outputFormat',step->>'purpose',step->>'descriptionPolicy',(step->>'temperature')::numeric);
    ordinal := ordinal + 1;
  end loop;
  select jsonb_build_object('id', c.id, 'name', c.name, 'description', c.description, 'revision', c.revision,
    'createdAt', c.created_at, 'updatedAt', c.updated_at,
    'steps', (select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'modelId',s.model_id,'systemPrompt',s.system_prompt,
      'userPrompt',s.user_prompt,'inputMode',s.input_mode,'outputFormat',s.output_format,'purpose',s.purpose,
      'descriptionPolicy',s.description_policy,'temperature',s.temperature) order by s.position)
      from public.nonchalant_chain_steps s where s.chain_id = c.id))
    into result from public.nonchalant_chains c where c.id = chain_uuid;
  perform set_config('nonchalant.chain_save_id', coalesce(previous_guard, ''), true);
  return result;
exception when others then
  perform set_config('nonchalant.chain_save_id', coalesce(previous_guard, ''), true);
  raise;
end;
$$;
revoke all on function public.nonchalant_save_chain(uuid,integer,jsonb) from public, anon, authenticated;
grant execute on function public.nonchalant_save_chain(uuid,integer,jsonb) to authenticated;
comment on table public.nonchalant_chains is 'Standalone Nonchalant chain definitions, independent of humor flavors and studies; verified superadmin RLS.';
comment on table public.nonchalant_chain_steps is 'Ordered standalone prompt steps; provider credentials are never stored here.';
comment on function public.nonchalant_save_chain(uuid,integer,jsonb) is 'Atomic chain save using caller permissions, model visibility, audit stamping and optimistic revision checks.';
notify pgrst, 'reload schema';
