# Nonchalant data contract

Prepared **2026-11-30** from local Chucklesome generated types and application callers, updated **2026-12-01** for Supabase provider credential storage and the Next.js App Router migration. The credential table, protected profile flag, and credential access policies are checked against the live Funnybone project. Caption and study contracts remain source-derived. The framework migration does not change Supabase schema or stored data.

Default local project: Funnybone `kqamlprouxiccpdlzhnv`, shared with the existing Model Registry and Chucklesome. It is separate from Prompt Studio's `apbmaxmpvkaltywewlsh` project. The backend can be configured for another matching schema using public project settings and that project's valid user JWTs, after applying the provider credential migration.

## Existing Supabase reads

- `llm_providers`: `id,name`.
- `llm_models`: `id,name,provider_model_id,llm_provider_id,is_temperature_supported`.
- `studies`, `images`, `study_image_sets`, `study_image_set_image_mappings`: authorize and plan study requests using the caller's accessible rows.
- `humor_flavors`, `humor_flavor_mix`, `humor_flavor_steps`, `humor_flavor_step_types`, `llm_input_types`, `llm_output_types`: bounded chain snapshots and supported step semantics.
- Supabase Auth `/auth/v1/user`: verifies the initiating user; user-editable metadata is not used for authorization.
- `profiles`: reads the verified user's own `id,is_superadmin` to authorize the workspace. The existing `profiles_protect_superadmin_flag` trigger prevents ordinary users promoting themselves.

Exact select fields, bounds, and accepted slugs are defined in `src/supabase.ts`. Missing schema or permissions produce explicit errors. The app does not create missing tables or invent catalog rows.

The application uses Next.js 16.4.6 App Router with strict TypeScript. `app/page.tsx` renders the React dashboard in `client/App.tsx`, while Node.js Route Handlers for `/api/*`, `/pipeline/*`, `/health` and `/config` delegate to `src/app.ts` through `src/runtime.ts`. `proxy.ts` sets a per-request Content Security Policy nonce, and the dashboard page is dynamically rendered to use it. The framework change preserves database shapes, encryption envelopes, job records, audit behavior, authorization, `.env.local` and existing `.data` files. The existing `NONCHALANT_ENCRYPTION_KEY` is unchanged. No Supabase migration is needed for the framework change.

## Existing Supabase writes from end-user generation

`captions`: deterministic UUID per project/user/job/task/output index, image ID, flavor ID, content, private visibility, initiating profile/audit IDs, and minimal job metadata. It does not overwrite an existing caption on conflict. Readback verifies saved identity/content before proceeding.

`study_caption_mappings`: links saved captions to the authorized study. Retry reads existing links and inserts only missing mappings. A uniqueness constraint on `(study_id,caption_id)` is not assumed; the local/distributed worker lease serializes this backend's same-task saves. Changes by unrelated writers are outside that lease.

All calls use the signed-in user's JWT plus the public project key. Existing RLS and grants remain authoritative. No service-role key, worker bypass credential, mutation RPC, or original Nonchalant queue/history table is used.

## Supabase provider credentials

`public.nonchalant_provider_credentials` stores one encrypted credential per `llm_providers.id`: adapter, optional compatible base URL, AES-256-GCM envelope, last four key characters, and server-stamped `updated_at,updated_by`. RLS permits access only when the caller's own protected `profiles.is_superadmin` is true. Anonymous callers have no table privileges. The table contains no plaintext provider key or encryption key. Its migration is stored under `supabase/` in this repository.

The backend encrypts and decrypts using `NONCHALANT_ENCRYPTION_KEY`; associated data binds each envelope to Supabase project URL, provider ID, adapter and endpoint. API responses contain only connection metadata and masked status. Credential reads and upserts carry the initiating user's JWT, including during queued job processing. Supabase failures never fall back to an environment or local credential. Keep the same encryption key across all backend instances.

## Backend-owned state

Local SQLite tables (`.data/nonchalant.sqlite`) contain private key/value records, owner-scoped job indexes, and a queue. Records hold encrypted initiating access tokens, immutable prompt/model/endpoint snapshots, response checkpoints, progress and bounded errors. Provider credentials are stored in Supabase and are not cached here. Job-token encryption is AES-256-GCM with context binding. The local encryption key is a server environment secret or protected local key file.

For future Vercel deployment, Upstash Redis stores the same records under a project-specific namespace, with sorted job/queue indexes and atomic lease/counter commands. It is configured explicitly and has not been provisioned or contacted during tests. Redis access tokens remain server-only.

At local server startup, `instrumentation.ts` calls `src/runtime.startLocalRecovery()` to initialize shared storage and a two-second recovery timer before HTTP requests arrive. Its registration runs only in the Node.js runtime and skips both Vercel and the production-build phase, so builds do not initialize the backend. Service initialization remains lazy on Vercel. Module-local initialization is refreshed by Next.js development hot reloads, while one globally shared storage handle and one recovery timer are retained. The local timer calls the latest service getter; changing storage configuration requires restarting the development server. Each API request also registers queued-work recovery through Next.js `after()`, which schedules processing after the response.

Vercel does not run the local recovery timer. Its Route Handlers use a 300-second maximum duration, and `/api/cron` remains available for an external recovery schedule when no browser is polling. The framework and function lifecycle do not make SQLite durable on Vercel; Redis is still required there.

Job ownership and the caller's protected Supabase superadmin profile protect all state APIs. These permissions do not grant caption or study access; database RLS must separately authorize the same user. Job requests are idempotent per project/user/request UUID. Intermediate outputs are checkpointed; saved token expiry can stop long-running jobs until the user explicitly retries with a new verified token.
