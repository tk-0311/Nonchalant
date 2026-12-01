-- Requires the existing Funnybone llm_providers and protected profiles.is_superadmin.
-- Only authenticated superadmins can read ciphertext or change credentials.
-- The AES-256-GCM decryption key stays in NONCHALANT_ENCRYPTION_KEY on the server.
create schema if not exists nonchalant_private;
revoke all on schema nonchalant_private from public, anon, authenticated;

create table public.nonchalant_provider_credentials (
  provider_id bigint primary key references public.llm_providers(id),
  adapter text not null check (adapter in ('openai', 'anthropic', 'gemini', 'xai', 'openai_compatible')),
  base_url text,
  envelope text not null check (
    length(envelope) between 60 and 8192
    and envelope ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$'
  ),
  last4 text not null check (length(last4) = 4),
  updated_at timestamptz not null default now(),
  updated_by uuid not null default auth.uid(),
  check (
    (adapter = 'openai_compatible' and base_url like 'https://%')
    or (adapter <> 'openai_compatible' and base_url is null)
  )
);

alter table public.nonchalant_provider_credentials enable row level security;
alter table public.nonchalant_provider_credentials force row level security;
revoke all on public.nonchalant_provider_credentials from public, anon, authenticated;
grant select, insert, update, delete on public.nonchalant_provider_credentials to authenticated;

create function nonchalant_private.stamp_provider_credential()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end;
$$;
revoke all on function nonchalant_private.stamp_provider_credential() from public, anon, authenticated;

create trigger nonchalant_stamp_provider_credential
before insert or update on public.nonchalant_provider_credentials
for each row execute function nonchalant_private.stamp_provider_credential();

create policy nonchalant_credentials_superadmin_select
on public.nonchalant_provider_credentials for select to authenticated
using (exists (
  select 1 from public.profiles
  where id = (select auth.uid()) and is_superadmin is true
));

create policy nonchalant_credentials_superadmin_insert
on public.nonchalant_provider_credentials for insert to authenticated
with check (
  updated_by = (select auth.uid()) and exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and is_superadmin is true
  )
);

create policy nonchalant_credentials_superadmin_update
on public.nonchalant_provider_credentials for update to authenticated
using (exists (
  select 1 from public.profiles
  where id = (select auth.uid()) and is_superadmin is true
))
with check (
  updated_by = (select auth.uid()) and exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and is_superadmin is true
  )
);

create policy nonchalant_credentials_superadmin_delete
on public.nonchalant_provider_credentials for delete to authenticated
using (exists (
  select 1 from public.profiles
  where id = (select auth.uid()) and is_superadmin is true
));

comment on table public.nonchalant_provider_credentials is
  'Nonchalant provider credentials: AES-256-GCM ciphertext only; server owns the decryption key; superadmin RLS.';
