-- Run as database administrator after the standalone-chain migration.
-- Every test write is rolled back by an exception subtransaction.
-- The non-admin JWT subject may be an imported profile without an Auth account:
-- this simulates database RLS only, creates no account and changes no privileges.
-- The API's separate verified-user requirement is covered by route tests.
do $$
declare
  admin_id uuid;
  regular_id uuid;
  model_id bigint;
  step_id uuid := gen_random_uuid();
  definition jsonb;
  saved jsonb;
  changed jsonb;
  chain_uuid uuid;
  affected integer;
begin
  select u.id into admin_id from auth.users u join public.profiles p on p.id=u.id
  where p.is_superadmin is true
    and exists (select 1 from llm_registry_private.admins a where a.profile_id=u.id)
  order by u.id limit 1;
  select p.id into regular_id from public.profiles p
  where p.is_superadmin is not true order by p.id limit 1;
  select id into model_id from public.llm_models order by id limit 1;
  if admin_id is null or regular_id is null or model_id is null then
    raise exception 'Checks require a superadmin Auth user, non-admin profile and registered model';
  end if;
  definition := jsonb_build_object('name','__nonchalant_chain_access_check__','description','Test writes are rolled back',
    'steps',jsonb_build_array(jsonb_build_object('id',step_id,'name','Describe','modelId',model_id,
      'systemPrompt','Be concise','userPrompt','{{input}} {{var:tone}}',
      'inputMode','text','outputFormat','text','purpose','general','descriptionPolicy','always','temperature',null)));
  begin
    perform set_config('request.jwt.claim.sub',admin_id::text,true);
    perform set_config('request.jwt.claims',json_build_object('sub',admin_id,'role','authenticated')::text,true);
    execute 'set local role authenticated';
    saved := public.nonchalant_save_chain(null,null,definition);
    chain_uuid := (saved->>'id')::uuid;
    if (saved->>'revision')::integer <> 1 or saved->'steps'->0->>'id' <> step_id::text then
      raise exception 'Create did not preserve the canonical definition';
    end if;
    if not exists(select 1 from public.nonchalant_chains where id=chain_uuid and created_by=admin_id and updated_by=admin_id) then
      raise exception 'Chain audit fields were not database-stamped';
    end if;
    execute 'set constraints all immediate';
    changed := public.nonchalant_save_chain(chain_uuid,1,jsonb_set(definition,'{name}','"Changed chain"'::jsonb));
    if (changed->>'revision')::integer <> 2 or changed->>'name' <> 'Changed chain' then
      raise exception 'Atomic chain update failed';
    end if;
    begin
      perform public.nonchalant_save_chain(chain_uuid,1,definition);
      raise exception 'Stale revision was accepted';
    exception when sqlstate 'P0001' then
      if sqlerrm <> 'NONCHALANT_CHAIN_STALE' then raise; end if;
    end;
    begin
      perform public.nonchalant_save_chain(chain_uuid,2,jsonb_set(definition,'{steps,0,userPrompt}','"{{step:1}}"'::jsonb));
      raise exception 'Forward output reference was accepted';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform public.nonchalant_save_chain(chain_uuid,2,jsonb_set(definition,'{steps,0,outputFormat}','"unsupported"'::jsonb));
      raise exception 'Unsupported output format was accepted';
    exception when check_violation then null;
    end;
    begin
      perform public.nonchalant_save_chain(chain_uuid,2,jsonb_set(definition,'{steps,0,userPrompt}','"{{var:constructor}}"'::jsonb));
      raise exception 'Reserved template variable was accepted';
    exception when invalid_parameter_value then null;
    end;
    if not exists(select 1 from public.nonchalant_chains where id=chain_uuid and revision=2 and name='Changed chain')
      or not exists(select 1 from public.nonchalant_chain_steps where id=step_id and user_prompt='{{input}} {{var:tone}}') then
      raise exception 'A failed edit modified the previously saved recipe';
    end if;
    insert into public.nonchalant_chain_steps
      (id,chain_id,position,name,model_id,system_prompt,user_prompt,input_mode,output_format,purpose,description_policy,temperature)
    select gen_random_uuid(),s.chain_id,1,'Extra step',s.model_id,s.system_prompt,'{{step:1}}',s.input_mode,s.output_format,s.purpose,s.description_policy,s.temperature
    from public.nonchalant_chain_steps s where s.id=step_id;
    if not exists(select 1 from public.nonchalant_chains where id=chain_uuid and revision=3 and updated_by=admin_id) then
      raise exception 'Direct step insert did not advance the chain revision';
    end if;
    delete from public.nonchalant_chain_steps where chain_id=chain_uuid and position=1;
    if not exists(select 1 from public.nonchalant_chains where id=chain_uuid and revision=4) then
      raise exception 'Direct step delete did not advance the chain revision';
    end if;
    changed := public.nonchalant_save_chain(chain_uuid,4,definition);
    if (changed->>'revision')::integer <> 5 then raise exception 'Atomic RPC incremented revision more than once'; end if;
    update public.nonchalant_chains set created_by=regular_id,updated_by=regular_id,revision=999 where id=chain_uuid;
    if not exists(select 1 from public.nonchalant_chains where id=chain_uuid and revision=6 and created_by=admin_id and updated_by=admin_id) then
      raise exception 'Audit and revision spoofing was not prevented';
    end if;
    perform set_config('request.jwt.claim.sub',regular_id::text,true);
    perform set_config('request.jwt.claims',json_build_object('sub',regular_id,'role','authenticated')::text,true);
    select count(*) into affected from public.nonchalant_chains;
    if affected <> 0 then raise exception 'Regular user can read chain definitions'; end if;
    select count(*) into affected from public.nonchalant_chain_steps;
    if affected <> 0 then raise exception 'Regular user can read chain steps'; end if;
    update public.nonchalant_chains set name='Denied' where id=chain_uuid;
    get diagnostics affected = row_count;
    if affected <> 0 then raise exception 'Regular user can edit a chain'; end if;
    delete from public.nonchalant_chain_steps where chain_id=chain_uuid;
    get diagnostics affected = row_count;
    if affected <> 0 then raise exception 'Regular user can remove chain steps'; end if;
    begin
      perform public.nonchalant_save_chain(chain_uuid,6,definition);
      raise exception 'Regular user can save a chain';
    exception when insufficient_privilege then null;
    end;
    execute 'set local role anon';
    begin
      perform public.nonchalant_save_chain(null,null,definition);
      raise exception 'Anonymous caller can save a chain';
    exception when insufficient_privilege then null;
    end;
    begin
      perform 1 from public.nonchalant_chains;
      raise exception 'Anonymous caller can read chains';
    exception when insufficient_privilege then null;
    end;
    raise exception using errcode='PZ001',message='Standalone chain checks passed; rolling back test writes';
  exception when sqlstate 'PZ001' then null;
  end;
end;
$$;
