-- API routing belongs to the shared provider registry, separate from key rotation.
-- Existing registry RLS, grants and audit trigger continue to protect these fields.
alter table public.llm_providers
  add column api_adapter text,
  add column api_base_url text,
  add constraint llm_providers_api_settings_check check (
    case
      when api_adapter is null then api_base_url is null
      when api_adapter = 'openai_compatible' then
        api_base_url is not null
        and char_length(api_base_url) between 1 and 500
        and api_base_url ~ '^https://[^[:space:]]+$'
      when api_adapter in ('openai', 'anthropic', 'gemini', 'xai') then
        api_base_url is null
      else false
    end
  );

-- Copy the exact saved routing metadata; never infer a provider's API from its
-- display name or read/decrypt its credential envelope. Credential rows retain
-- their original routing identity so an endpoint edit requires an explicit key
-- update before that credential can be used with the new endpoint.
update public.llm_providers as provider
set api_adapter = credential.adapter,
    api_base_url = credential.base_url
from public.nonchalant_provider_credentials as credential
where provider.id = credential.provider_id
  and provider.api_adapter is null
  and provider.api_base_url is null;

comment on column public.llm_providers.api_adapter is
  'Nonchalant API format configured in Model Registry; NULL means not configured. API keys are stored separately.';
comment on column public.llm_providers.api_base_url is
  'HTTPS base URL for openai_compatible providers; the server also enforces its exact hostname allowlist.';

notify pgrst, 'reload schema';
