# Nonchalant

A Next.js application with a standalone prompt-chain builder, run inspector and generation API. It manages provider credentials, runs ordered text/image prompts, caches image descriptions and retains private execution history. Existing Chucklesome caption-job endpoints remain available separately.

The application uses Next.js 16.4.6 App Router, React and TypeScript with strict type checking. `app/layout.tsx` and `app/page.tsx` provide the application shell. `client/App.tsx` is the client component that owns the workspace, and `client/components.tsx` contains its forms and views. Next.js Route Handlers under `app/` pass API requests to the existing `src/app.ts` backend through `src/runtime.ts`; the provider, encryption and job services remain server code in `src/`. Next.js builds both the dashboard and its Node.js API routes into `.next/`.

This is a new implementation of the core generation API. It is not the original unavailable Nonchalant source, and it does not implement that service's image-upload/import/S3 pipeline or every specialized humor step.

## Test locally

Requires **Node.js 24**. The local server binds to loopback at **http://localhost:4010**.

```sh
npm ci
npm run setup
npm run dev
```

`npm run dev` starts the Next.js development server on `127.0.0.1:4010`, with Fast Refresh for dashboard changes and development recompilation for API routes. Restart it after changing backend environment settings. For a production-style local run, use `npm run build` followed by `npm start`; the production server uses the same host and port. Run only one server on port 4010 at a time.

`npm run setup` creates an ignored `.env.local` and generates a stable encryption key without printing it. It leaves existing settings unchanged. Next.js loads `.env.local` for the backend automatically. Configure `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` with the same public values as the existing Funnybone/Chucklesome project, `kqamlprouxiccpdlzhnv`. Local job storage defaults to the existing SQLite database in `.data`; these files and the existing encryption key are preserved.

The setup screen reports the actual missing or invalid settings. Locally, update `.env.local` and restart Nonchalant. On Vercel, update the project's environment settings and redeploy. `GET /config` returns safe public diagnostics with HTTP 200 even when backend setup is incomplete: `backendReady`, `missingSettings`, `invalidSettings` and the selected `storage`. It never returns encryption or server storage keys. The dashboard waits until `backendReady` is true before initializing sign-in; generation and job APIs still enforce their runtime requirements.

1. Open http://localhost:4010 and sign in with your existing Supabase account.
2. Sign in with an account whose `public.profiles.is_superadmin` is `true`. Supabase protects that flag from ordinary users changing it. Other users can sign in and see their account UUID, but cannot manage credentials or generate captions. The former `NONCHALANT_ADMIN_USER_IDS` environment setting is no longer used.
3. In **Model registry → Providers**, register or edit a provider's name, API format and, for OpenAI-compatible services, its HTTPS base URL. Then open **Connections**, select that provider and save its API key. Connections shows the registry's API settings without editing them. The key is encrypted server-side; future reads show only its configured status and last four characters. Re-entering a key replaces that provider connection's saved key.
4. Open **Prompt chains → New chain**, name the chain and add up to 20 ordered steps. Choose a registered model, system/user prompts, text or image input, and text or JSON output for each step. Save, then use **Preview inputs** with text, named variables and an optional saved image UUID. **Run chain** calls real providers and stores private run history. Previewing does not call a model.

Providers and models come from Chucklesome's `llm_providers` and `llm_models` tables. Open **Model registry** in Nonchalant to search, register and edit providers and models. Saved records update Connections and Prompt chains immediately. A provider's adapter determines which API is used, while a model's `provider_model_id` is sent unchanged to that provider.

The registry supports provider names, API formats, compatible API base URLs, model display names, exact provider model IDs, provider relationships and temperature capability. Edit loads an existing record; Cancel leaves it unchanged. Failed saves retain the form draft. API routing metadata is stored on `llm_providers.api_adapter` and `api_base_url`; provider API keys are configured separately under **Connections**. Existing database registry permissions remain authoritative in addition to Nonchalant's superadmin check. Renaming a provider preserves its encrypted connection. Changing its API format or endpoint requires saving its key again in Connections before using the changed settings. Model and provider edits do not rewrite jobs that already snapshot those settings.

Email/password sign-in requires no OAuth callback change. Google sign-in requires the local origin `http://localhost:4010/` in the project's Supabase Auth redirect allowlist. No Auth settings are changed automatically.

The [provider credential migration](supabase/migrations/20261201095158_nonchalant_provider_credentials.sql), [private job storage migration](supabase/migrations/20261201114918_nonchalant_supabase_job_storage.sql) and [provider API settings migration](supabase/migrations/20261201123600_nonchalant_provider_api_settings.sql) create Nonchalant's encrypted provider credential storage, private backend job state and provider routing metadata. Apply these before pointing Nonchalant at another project with the matching Funnybone schema. The API settings migration copies saved routing metadata exactly without reading or changing encrypted keys; providers without a saved configuration remain unset until configured in Model Registry. Provider credential access relies on the existing protected `profiles.is_superadmin` flag. [Provider credential integration checks](supabase/tests/provider-credentials.sql) exercise superadmin writes, regular-user denials, anonymous denial and self-promotion protection. [Provider API settings checks](supabase/tests/provider-api-settings.sql) verify registry-admin edits, audit preservation, invalid-setting constraints and denied non-admin changes. Their test writes are rolled back.

The [standalone chain migration](supabase/migrations/20261201132443_nonchalant_standalone_chains.sql) adds `nonchalant_chains`, ordered `nonchalant_chain_steps` and an atomic `SECURITY INVOKER` save RPC. Definitions use the caller's JWT, protected superadmin RLS and database-stamped audits. Saves replace a recipe atomically and require the current revision for edits; stale saves return 409 while the browser retains the draft. [Chain database checks](supabase/tests/standalone-chains.sql) verify revisions, rollback, model visibility, audits and denied non-admin access without retaining test rows.

## Keys and authorization

- Supabase Auth verifies each caller's JWT. The verified user's protected `profiles.is_superadmin` flag controls credential management and generation. Background jobs recheck it before each execution step, so revoking superadmin access also stops queued work. User-editable Auth metadata never grants access.
- Registry, study, caption and provider credential requests use the public Supabase key plus the initiating user's JWT, and remain subject to existing RLS policies.
- Supabase job storage uses a separate backend-only server key: `NONCHALANT_SUPABASE_STORAGE_KEY`, or the integration-provided `SUPABASE_SECRET_KEY`, or the legacy `SUPABASE_SERVICE_ROLE_KEY`. This key is used only by the private state adapter; it never replaces the user's JWT for registry, caption or provider credential requests and is never sent to the browser. Do not give a server key a `NEXT_PUBLIC_` name.
- Provider keys are stored separately from the registry in `public.nonchalant_provider_credentials` in the same Supabase project. The backend encrypts keys with AES-256-GCM before saving and binds ciphertext to the project, provider ID, adapter, and endpoint. Plaintext keys never enter Supabase rows, browser responses, or job snapshots. The dashboard clears its password field after saving. Database RLS restricts encrypted records to authenticated superadmins; the Nonchalant API returns only masked status.
- Keep `NONCHALANT_ENCRYPTION_KEY` stable. Losing it prevents saved keys and queued job credentials from being decrypted. In local development only, an omitted key is generated into a protected `.data/local-encryption.key` file. Production requires an explicit secret.
- Jobs retain the initiating JWT encrypted so local processing can continue after the browser closes. Expired or invalid sessions stop processing; sign in and explicitly retry to supply a fresh token. Refresh tokens are never saved by the backend.
- Add and rotate all provider keys through **Provider connections**. Provider environment variables and local SQLite/Redis credential records are no longer used as fallbacks. An unavailable Supabase database fails the operation instead of silently using an old key.
- OpenAI-compatible services require an explicit HTTPS base URL and its exact hostname in `COMPATIBLE_API_HOSTS`. Trusted image download hosts must be listed in `IMAGE_ALLOWED_HOSTS`. The configured Supabase project's `/storage/v1/object/` URLs are also accepted. Redirects, IP-address endpoints, and arbitrary generation-request endpoints are rejected.
- `proxy.ts` sets a per-request nonce in the dashboard's Content Security Policy. The dashboard page is dynamically rendered so its scripts can use that nonce.

## Connect a local Chucklesome instance

In Chucklesome's local environment, set:

```dotenv
NEXT_PUBLIC_API_BASE_URL=http://localhost:4010
```

Keep its existing matching Supabase settings. Restart Chucklesome. Add its exact browser origin to this backend's `ALLOWED_ORIGINS` (the example includes `http://localhost:3002`). This repository does not change Chucklesome's files or deployments.

Implemented API:

| Route                                  | Behavior                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------ |
| `GET /health`                          | Health and configuration readiness; no secrets                           |
| `GET /config`                          | Public Supabase configuration and safe backend setup diagnostics          |
| `GET /api/me`                          | Verified current identity and server-admin readiness                     |
| `GET /api/providers`                   | Registry models/providers with masked connection status                  |
| `POST /api/providers`                  | Register a provider and its API settings with verified audit identity       |
| `PATCH /api/providers/:id`             | Edit a provider's name, API format and compatible endpoint                 |
| `GET /api/models`                      | List registered models                                                   |
| `GET /api/prompt-chains`               | Read existing humor flavors, ordered prompt steps and configuration issues |
| `GET /api/chains`                      | List standalone chain definitions and ordered steps                       |
| `POST /api/chains`                     | Create a standalone chain atomically                                     |
| `GET /api/chains/:id`                  | Read one standalone chain                                                |
| `PUT /api/chains/:id`                  | Save a chain using its expected revision                                 |
| `POST /api/chains/:id/preview`          | Validate inputs and preview prompt substitutions without calling models   |
| `POST /api/chains/:id/runs`             | Queue a standalone chain with a UUID Idempotency-Key                      |
| `POST /api/models`                     | Register a model and its provider relationship                            |
| `PATCH /api/models/:id`                | Update one model's name, provider model ID, provider or temperature support |
| `PUT /api/providers/:id/key`           | Save or replace an encrypted API key using that provider's registry settings |
| `POST /api/generate`                   | Queue a model test with text input                                       |
| `GET /api/jobs`                        | Current user's recent jobs                                               |
| `GET /api/jobs/:id`                    | Current user's detailed result and progress                              |
| `POST /api/jobs/:id/retry`             | Explicitly retry failed tasks                                            |
| `POST /pipeline/generate-captions`     | Accept a Chucklesome study caption request; returns HTTP 202 and `jobId` |
| `GET /pipeline/caption-job/:id`        | Chucklesome-compatible status/progress/task projection                   |
| `POST /pipeline/caption-job/:id/retry` | Retry a failed caption job                                               |
| `GET /api/cron`                        | Secret-authenticated production recovery trigger                         |

Authenticated routes require `Authorization: Bearer <Supabase access token>`. Standalone chain runs accept `{input, imageId?, variables}` and require a UUID `Idempotency-Key`. Variable values are strings; keys use letters, numbers and underscores and are sorted before hashing. Duplicate submissions return the accepted job even if its chain was subsequently edited. Reusing the key for different input returns 409. Existing caption-pipeline and model-test endpoints remain compatible.

Provider registry forms save `{name,api_adapter,api_base_url}`. Supported API formats are `openai`, `anthropic`, `gemini`, `xai` and `openai_compatible`. Built-in formats require a null base URL; compatible formats require an HTTPS URL whose exact hostname is in the server's `COMPATIBLE_API_HOSTS`. The key endpoint accepts only `{apiKey}` and resolves its format and endpoint from the provider registry, so rotating a key cannot change API routing. A stored key whose routing identity no longer matches the registry is marked for update and cannot start new generation requests until it is saved again.

Caption jobs snapshot the user's accessible study, image rows, flavor steps and model identities. An explicit flavor uses its configured mix count, or one caption; omitted flavors use `humor_flavor_mix`. Supported generic LLM/text/image input steps and text/JSON output slugs are enumerated in `src/supabase.ts`. Unknown specialized types fail before execution. `is_hidden` is display metadata, not an enabled/disabled flag. Limits are 40 image/flavor tasks per accepted job and 20 steps per flavor.

The legacy caption pipeline supports `{{image_description}}`, `{{additional_context}}`, `{{previous}}`, `{{input}}`, and `{{step:1}}` for an earlier step. Unrecognized placeholders fail explicitly. Its final caption step receives an instruction to return an exact-size JSON string array. Plain text is accepted for one caption; newline-separated captions are accepted for multiple captions when the count matches. These caption-specific instructions are not added to standalone chain runs. The standalone model-test API remains available, but the dashboard uses Prompt chains instead of Playground.

Standalone chains are independent of humor flavors, mixes, studies and caption persistence. The editor supports creating, editing, cloning and reordering named steps. Prompts can reference `{{input}}`, `{{previous}}`, `{{step:1}}` (the first step in execution order), `{{image_description}}`, `{{additional_context}}` and `{{var:tone}}`. Forward references and unknown placeholders fail before saving. Inputs are substituted once, so text supplied by a user is not reinterpreted as a template. Previews show substitutions with labeled placeholders for outputs that have not run yet, validate missing variables/descriptions and check provider readiness without calling models.

An **Image description** step has an explicit policy: always generate, generate only if missing, or reuse only. Reused descriptions skip model calls and image downloads. Existing descriptions come from accessible image rows; generated descriptions are cached privately per user/image/URL in the same durable state store as jobs. This cache uses Supabase in production and the selected local state backend during development. Original course image rows and their RLS policies are not modified. The two canonical restored-image CDNs are configured in `IMAGE_ALLOWED_HOSTS`; arbitrary image URLs are not accepted. Inputs currently select an existing image UUID, rather than uploading a new file.

Accepted runs snapshot prompts, models, provider routing, policies and the chain revision. Each step exposes its rendered prompts, output, status, error, elapsed time and actual token usage when supplied by the provider. JSON steps receive an explicit JSON-only instruction and their responses are validated after checkpointing. Explicit retry preserves earlier successful steps; description-cache failures retry saving the retained output without another model call. Interrupted provider requests require an explicit retry because their charge/result may be uncertain. The history is owner-scoped and remains separate from Chucklesome's legacy `llm_prompt_chains` history.

Captions are saved privately with audit IDs and deterministic caption UUIDs, then linked through `study_caption_mappings`. Backend jobs use Nonchalant's own private state tables, rather than the original service's queue, request or LLM-response-history tables. Inspect its jobs in this dashboard; Chucklesome's original database-backed Caption Jobs page will not list them. Other Nonchalant routes return an explicit unsupported-endpoint error.

## Job reliability

Job storage defaults to Supabase on Vercel and SQLite locally. Select a backend explicitly with `NONCHALANT_STORAGE=supabase`, `sqlite` or `redis`; Vercel requires durable storage and cannot use local SQLite. Local Supabase storage also needs the backend-only server storage key. Redis is optional and is selected with `NONCHALANT_STORAGE=redis` plus `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

The Supabase adapter stores records in `nonchalant_private.state_records`, `nonchalant_private.job_index` and `nonchalant_private.job_queue`. It calls the `SECURITY INVOKER` RPC `public.nonchalant_state`, which permits execution only by `service_role`; anonymous and authenticated browser roles have no execution grants. The private state store holds encrypted initiating access tokens alongside prompt snapshots, response checkpoints, progress and errors. Atomic operations implement leases, insert-if-absent records and rate limits across workers. Provider credentials remain in their existing encrypted Supabase table with superadmin RLS.

With the local default, jobs and execution checkpoints persist in `.data/nonchalant.sqlite`. On local server startup, `instrumentation.ts` initializes storage and queue recovery before HTTP requests arrive. Build execution does not initialize the service, and Vercel initializes it lazily when an API request arrives. One shared storage handle survives development hot reloads, while each refreshed API module initializes its own service. Restart the development server after changing the selected backend, data directory or storage connection settings.

Locally, one recovery timer runs every two seconds and calls the latest service instance to resume queued work. API requests also schedule recovery through Next.js `after()`, which keeps processing attached to the request lifecycle after a response is sent. Vercel uses request-driven recovery and the optional cron endpoint instead of a timer. Owner-scoped job lookups prevent another user from reading results. Stored leases are renewed and serialize saves across workers.

Each successful model response is checkpointed before caption persistence. A failed caption save can be retried without another model call. Invalid final output requires an explicit retry that regenerates only the final response and can incur another provider charge. An interrupted in-flight provider call also requires explicit retry because the provider may already have charged for it. Provider calls are not automatically retried. A process killed before checkpointing its response cannot guarantee exactly-once provider billing.

Caption records use deterministic IDs; retry repairs partial caption/study-link saves and refuses to overwrite an edited caption. The existing schema's study-link uniqueness constraint was not verified, so the lease is required to serialize this service's own saves. The provider-credential migration does not change caption or study tables.

## Vercel deployment

Vercel uses its native Next.js framework support. Route Handlers run in the Node.js runtime with a 300-second function budget. The same Next.js application serves the dashboard and API locally and on Vercel; no separate Vite build, custom Node server or `api/index.ts` entry point is needed. Use this directory as the project root and leave the Output Directory override unset so Next.js uses its default output.

Configure the project as follows:

1. Use the existing Funnybone Supabase project with the [private state and provider credential migrations](supabase/migrations/). Supabase is the default durable job backend on Vercel; no Redis service is required.
2. Set `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` and the same stable `NONCHALANT_ENCRYPTION_KEY` in Vercel's environment. Supply the backend storage key as `NONCHALANT_SUPABASE_STORAGE_KEY`, or use the Supabase integration's `SUPABASE_SECRET_KEY` or legacy `SUPABASE_SERVICE_ROLE_KEY`. The configured integration supplies a server key. Encryption and server storage keys remain backend-only and must not use a `NEXT_PUBLIC_` prefix. Use the existing encryption key when adding another deployment so saved provider keys and job tokens remain decryptable.
3. Select the Next.js framework preset, install with `npm ci` and build with `npm run build`. After changing environment settings, redeploy. The setup screen identifies missing or invalid settings before sign-in.
4. Add the deployed dashboard origin to Supabase's OAuth redirects if using Google sign-in. Set Chucklesome's API base URL only after verifying authenticated generation and persistence against the intended environment.
5. For unattended recovery of jobs longer than one function invocation, configure a scheduler to call `/api/cron` with `Authorization: Bearer <CRON_SECRET>`. A Vercel Cron example is in `vercel.cron.example.json`; its once-per-minute schedule requires a plan that supports that frequency. The default deployment does not silently enable a paid scheduling feature. Without a recovery schedule, polling a job resumes it, but a long job can pause after its function budget if the browser is closed.

Route Handlers use Next.js [`after()`](https://nextjs.org/docs/app/api-reference/functions/after) to continue processing after accepting a job, while Supabase keeps private state across invocations. All tasks remain bounded by the configured function duration. Redis can be selected explicitly as an alternative durable adapter.

## Checks

```sh
npm test
npm run typecheck
npm run build
```

Source tests cover mocked provider calls, encrypted Supabase credential persistence and rotation, private job storage operations, authenticated requests, superadmin revocation, job ownership, idempotency, checkpoints/retry behavior, durable local storage, serialized leases, safe API responses, setup diagnostics and React form/output rendering. Backend regression tests run through the TypeScript loader. A unified strict `tsconfig.json` covers the Next.js application, dashboard, API services and scripts. `npm run typecheck` checks those TypeScript sources, and `npm run build` produces the Next.js application. `npm test` does not call paid models or write to the live Supabase database. A real signed-in generation still requires your account and provider key.

Next.js is pinned to version 16.4.6. The Supabase JavaScript SDK is pinned to version 2.78.0 and bundled from its npm package. React and React DOM are pinned to version 19.3.1. Backend provider calls use native `fetch`. See `THIRD_PARTY_NOTICES.md` for the Supabase license notice retained from the previous vendored bundle.
