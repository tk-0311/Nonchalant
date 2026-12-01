# Nonchalant data contract

Prepared **2026-11-30** from local Chucklesome generated types and application callers, updated **2026-12-01** for encrypted provider credentials, private Supabase job storage and the Next.js App Router application. Caption and study contracts remain source-derived. Nonchalant's own storage migrations are kept in `supabase/migrations/`; they do not alter caption or study records.

Default project: Funnybone `kqamlprouxiccpdlzhnv`, shared with the existing Model Registry and Chucklesome. It is separate from Prompt Studio's `apbmaxmpvkaltywewlsh` project. A different matching project needs Nonchalant's provider credential and private job state migrations, its public connection settings and valid user JWTs, plus a backend server key when using Supabase job storage.

## Existing Supabase reads

- `llm_providers`: `id,name`.
- `llm_models`: `id,name,provider_model_id,llm_provider_id,is_temperature_supported`.
- `studies`, `images`, `study_image_sets`, `study_image_set_image_mappings`: authorize and plan study requests using the caller's accessible rows.
- `humor_flavors`, `humor_flavor_mix`, `humor_flavor_steps`, `humor_flavor_step_types`, `llm_input_types`, `llm_output_types`: bounded chain snapshots and supported step semantics.
- Supabase Auth `/auth/v1/user`: verifies the initiating user; user-editable metadata is not used for authorization.
- `profiles`: reads the verified user's own `id,is_superadmin` to authorize the workspace. The existing `profiles_protect_superadmin_flag` trigger prevents ordinary users promoting themselves.

Exact select fields, bounds, and accepted slugs are defined in `src/supabase.ts`. Missing schema or permissions produce explicit errors. The app does not create missing tables or invent catalog rows.

The application uses Next.js 16.4.6 App Router with strict TypeScript. `app/page.tsx` renders the React dashboard in `client/App.tsx`, and Node.js Route Handlers serve `/api/*`, `/pipeline/*`, `/health` and `/config`. `src/runtime.ts` manages the backend service and recovery lifecycle. `proxy.ts` sets a per-request Content Security Policy nonce, and the dashboard page is dynamically rendered to use it. Existing provider encryption envelopes, job payloads, audit behavior, user authorization and local `.data` files are preserved. The same stable `NONCHALANT_ENCRYPTION_KEY` is used locally and in the deployed backend.

`GET /config` supplies only validated public Supabase settings and safe setup diagnostics: `backendReady`, `missingSettings`, `invalidSettings` and selected `storage`. This endpoint returns HTTP 200 for incomplete setup without requiring durable storage to initialize. An invalid public key is returned as an empty value rather than exposing a mistakenly supplied privileged key. The dashboard reports the actual missing or invalid setting names, uses local or Vercel setup guidance and does not initialize sign-in while `backendReady` is false. Runtime and generation APIs continue enforcing their full configuration requirements.

## Registry management

Nonchalant's **Model registry** view creates and updates `llm_providers` and `llm_models` through authenticated POST/PATCH API routes. Provider writes accept only `name`; model writes accept only `name,provider_model_id,llm_provider_id,is_temperature_supported`. Inserts set both audit user UUIDs to the verified caller, and updates set only `modified_by_user_id` while preserving creation fields. Existing database audit triggers and registry RLS remain authoritative. These requests use the public Supabase key plus the caller's JWT, never the private job-storage key.

Registry saves return the confirmed catalog row and update the shared client catalog for Connections and Playground. Provider credentials remain separate and bound to provider IDs. Queued jobs keep their immutable model/provider snapshots when registry metadata changes. No registry schema migration or permission change is required.

## Existing Supabase writes from end-user generation

`captions`: deterministic UUID per project/user/job/task/output index, image ID, flavor ID, content, private visibility, initiating profile/audit IDs, and minimal job metadata. It does not overwrite an existing caption on conflict. Readback verifies saved identity/content before proceeding.

`study_caption_mappings`: links saved captions to the authorized study. Retry reads existing links and inserts only missing mappings. A uniqueness constraint on `(study_id,caption_id)` is not assumed; the local/distributed worker lease serializes this backend's same-task saves. Changes by unrelated writers are outside that lease.

Registry, study, caption and provider credential calls use the signed-in user's JWT plus the public project key. Existing RLS and grants remain authoritative for those operations. The separate private job state adapter uses a backend server key and never substitutes it for the initiating user's JWT on those calls. Original Nonchalant queue/history tables are not used.

## Supabase provider credentials

`public.nonchalant_provider_credentials` stores one encrypted credential per `llm_providers.id`: adapter, optional compatible base URL, AES-256-GCM envelope, last four key characters, and server-stamped `updated_at,updated_by`. RLS permits access only when the caller's own protected `profiles.is_superadmin` is true. Anonymous callers have no table privileges. The table contains no plaintext provider key or encryption key. Its migration is stored under `supabase/` in this repository.

The backend encrypts and decrypts using `NONCHALANT_ENCRYPTION_KEY`; associated data binds each envelope to Supabase project URL, provider ID, adapter and endpoint. API responses contain only connection metadata and masked status. Credential reads and upserts carry the initiating user's JWT, including during queued job processing. Supabase failures never fall back to an environment or local credential. Keep the same encryption key across all backend instances.

## Private Supabase job state

Supabase is the default job storage backend on Vercel. The [private job storage migration](supabase/migrations/20261201114918_nonchalant_supabase_job_storage.sql) creates `nonchalant_private.state_records`, `nonchalant_private.job_index` and `nonchalant_private.job_queue`. They retain encrypted initiating access tokens alongside immutable prompt/model/endpoint snapshots, response checkpoints, progress and bounded errors. Provider credentials remain in `public.nonchalant_provider_credentials` and are not duplicated in job state.

The adapter calls `public.nonchalant_state`, a `SECURITY INVOKER` RPC with execution granted only to `service_role`; neither `anon` nor `authenticated` can execute it. The RPC provides atomic record operations, insert-if-absent behavior, leases, job indexes, queue operations and rate limits. The backend key is read from `NONCHALANT_SUPABASE_STORAGE_KEY`, then `SUPABASE_SECRET_KEY`, then legacy `SUPABASE_SERVICE_ROLE_KEY`. It remains server-only, including when supplied by the Supabase/Vercel integration. Registry, caption and provider key operations still carry the initiating user's JWT and retain their RLS checks.

## Local and optional storage adapters

SQLite remains the default locally, using the existing `.data/nonchalant.sqlite` key/value records, owner-scoped indexes and queue. Existing `.data` files are untouched. Job-token encryption is AES-256-GCM with context binding; the key is a server environment secret or protected local key file.

`NONCHALANT_STORAGE=supabase` explicitly selects private Supabase job storage locally and requires the server storage key. `NONCHALANT_STORAGE=redis` selects the optional Redis adapter and requires `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Redis keeps the same records under a project-specific namespace with atomic lease/counter operations. Redis credentials remain server-only. Vercel cannot use local SQLite; its default Supabase backend does not require a Redis service.

At local server startup, `instrumentation.ts` calls `src/runtime.startLocalRecovery()` to initialize shared storage and a two-second recovery timer before HTTP requests arrive. Its registration runs only in the Node.js runtime and skips both Vercel and the production-build phase, so builds do not initialize the backend. Service initialization remains lazy on Vercel. Module-local initialization is refreshed by Next.js development hot reloads, while one globally shared storage handle and one recovery timer are retained. The local timer calls the latest service getter; changing storage configuration requires restarting the development server. Each API request also registers queued-work recovery through Next.js `after()`, which schedules processing after the response.

Vercel does not run the local recovery timer. Its Route Handlers use a 300-second maximum duration, with private state persisted in Supabase across invocations. `/api/cron` remains available for an external recovery schedule when no browser is polling. The framework and function lifecycle do not make local SQLite durable on Vercel.

Job ownership and the caller's protected Supabase superadmin profile protect all state APIs. These permissions do not grant caption or study access; database RLS must separately authorize the same user. Job requests are idempotent per project/user/request UUID. Intermediate outputs are checkpointed; saved token expiry can stop long-running jobs until the user explicitly retries with a new verified token.

Source tests use mocked provider calls to cover storage contracts, encrypted credentials and tokens, authorization, retries, concurrency and setup diagnostics. They do not call paid models. Live database checks are separate from the default source test command.
