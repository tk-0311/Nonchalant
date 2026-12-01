import { randomUUID, timingSafeEqual } from "node:crypto";
import { HttpError, UUID, positiveId, isStatusError } from "./errors";
import { createStore } from "./store";
import { loadCipher } from "./crypto";
import { SupabaseRepository } from "./supabase";
import { ProviderVault, validateProviderSettings } from "./vault";
import { SupabaseCredentialStore } from "./credentials";
import { StandaloneChainRepository } from "./chains";
import { prepareStandaloneChain, validateChainRunInput } from "./chain-plan";
import { validateImageUrl } from "./images";
import { ImageDescriptionCache } from "./description-cache";
import { JobService, publicJob, TERMINAL } from "./jobs";
import type { JobRecord, GenerationFunction } from "./jobs";
import type { NonchalantConfig } from "./config";
import type { Storage } from "./store";
import type { Cipher } from "./crypto";
import type { Vault } from "./vault";
import type { CaptionRepository } from "./contracts";
import type { ChainRunInput } from "../shared/chains";

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

async function body(
  request: Request,
  maxBytes = 65536,
): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new HttpError(415, "Send a JSON request.");
  if (Number(request.headers.get("content-length")) > maxBytes)
    throw new HttpError(413, "This request is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "A JSON request body is required.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new HttpError(413, "This request is too large.");
      }
      chunks.push(value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    if (isStatusError(error)) throw error;
    throw new HttpError(400, "Send a valid JSON object.");
  } finally {
    reader.releaseLock();
  }
}
function fields(
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new HttpError(400, "This request contains unsupported fields.");
}
function tokenFrom(request: Request): string {
  const value = request.headers.get("authorization") || "";
  const match = /^Bearer ([A-Za-z0-9_.-]{20,8192})$/i.exec(value);
  if (!match) throw new HttpError(401, "Sign in to use Nonchalant.");
  return match[1];
}
function idempotency(request: Request, required: boolean): string {
  const key = request.headers.get("idempotency-key");
  if (!key && !required) return randomUUID();
  if (!key || !UUID.test(key))
    throw new HttpError(
      400,
      "Provide a UUID Idempotency-Key for this request.",
    );
  return key;
}
function text(
  value: unknown,
  label: string,
  max: number,
  required = false,
): string {
  if (value === undefined && !required) return "";
  if (
    typeof value !== "string" ||
    value.length > max ||
    (required && !value.trim())
  )
    throw new HttpError(
      400,
      `${label} must contain ${required ? "1" : "0"}–${max} characters.`,
    );
  return value;
}
function isSecretEqual(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const aa = Buffer.from(a || "");
  const bb = Buffer.from(b || "");
  return aa.length > 0 && aa.length === bb.length && timingSafeEqual(aa, bb);
}

export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  // Next may use localhost internally even when the browser uses 127.0.0.1.
  const host = request.headers.get("host");
  if (host) {
    try {
      const external = new URL(`${url.protocol}//${host}`);
      if (external.host.toLowerCase() === host.toLowerCase())
        return external.origin;
    } catch { /* Fall back to the validated request URL. */ }
  }
  return url.origin;
}

export type Schedule = (promise: Promise<unknown>) => void;
export interface AppDependencies {
  store?: Storage;
  cipher?: Cipher;
  repository?: CaptionRepository;
  vault?: Vault;
  jobs?: JobService;
  generate?: GenerationFunction;
  chainRepository?: Pick<StandaloneChainRepository, "list" | "get" | "create" | "update" | "getImage">;
}
export interface HandleOptions {
  schedule?: Schedule;
}
export type NonchalantApp = Awaited<ReturnType<typeof createApp>>;

export async function createApp(
  config: NonchalantConfig,
  dependencies: AppDependencies = {},
) {
  const store = dependencies.store || (await createStore(config));
  const cipher = dependencies.cipher || (await loadCipher(config));
  const repository =
    dependencies.repository ||
    new SupabaseRepository({
      url: config.supabaseUrl || "https://unconfigured.invalid",
      publishableKey: config.publishableKey || "sb_publishable_unconfigured",
    });
  const vault =
    dependencies.vault || new ProviderVault({
      credentials: new SupabaseCredentialStore({
        url: config.supabaseUrl || "https://unconfigured.invalid",
        publishableKey: config.publishableKey || "sb_publishable_unconfigured",
      }),
      cipher,
      config,
    });
  const chainRepository = dependencies.chainRepository || new StandaloneChainRepository({
    url: config.supabaseUrl || "https://unconfigured.invalid",
    publishableKey: config.publishableKey || "sb_publishable_unconfigured",
  });
  const descriptionCache = new ImageDescriptionCache(store);
  const jobs =
    dependencies.jobs ||
    new JobService({
      store,
      cipher,
      config,
      repository,
      vault,
      descriptionStore: {
        saveImageDescription: async (token, imageId, description, options) => {
          const user = await repository.verifyUser(token);
          await descriptionCache.save(user.id, imageId, description, { ...options, imageUrl: options?.imageUrl ?? null });
        },
      },
      ...(dependencies.generate ? { generate: dependencies.generate } : {}),
    });

  async function identity(request: Request, admin = true) {
    if (!config.configured)
      throw new HttpError(
        503,
        "Configure the Supabase project URL and publishable key in .env.local.",
      );
    const token = tokenFrom(request);
    const user = await repository.verifyUser(token);
    const allowed = await vault.isAdmin(token, user.id);
    if (admin && !allowed)
      throw new HttpError(
        403,
        "This account does not have Nonchalant workspace access.",
      );
    return { user, token, admin: allowed };
  }
  function scheduleJob(job: JobRecord, schedule: Schedule): void {
    if (!TERMINAL.has(publicJob(job).status)) schedule(jobs.run(job.id));
  }
  async function prepareChain(token: string, userId: string, id: string, input: ChainRunInput) {
    const [chain, models, image, providers] = await Promise.all([
      chainRepository.get(token, id), repository.listModels(token),
      input.imageId ? chainRepository.getImage(token, input.imageId) : Promise.resolve(null),
      repository.listProviders(token),
    ]);
    if (image) {
      const cached = await descriptionCache.get(userId, image.id, image.url);
      if (cached) image.description = cached;
    }
    const prepared = prepareStandaloneChain(chain, input, models, image);
    const statuses = new Map<number, ReturnType<Vault["status"]>>();
    for (const [index, step] of chain.steps.entries()) {
      if (prepared.preview.steps[index].willReuseDescription) continue;
      const model = models.find((entry) => entry.id === step.modelId);
      const provider = providers.find((entry) => entry.id === model?.llm_provider_id);
      if (!provider) {
        prepared.preview.issues.push(`${step.name}: Its model provider is unavailable.`);
        continue;
      }
      if (!statuses.has(provider.id)) statuses.set(provider.id, vault.status(provider, token));
      const status = await statuses.get(provider.id)!;
      if (!provider.api_adapter)
        prepared.preview.issues.push(`${step.name}: Configure ${provider.name}'s API format in Model Registry.`);
      else if (!status?.hasKey || status.needsKeyUpdate)
        prepared.preview.issues.push(`${step.name}: Update ${provider.name}'s API key in Connections.`);
      if (step.inputMode === "image" && image) {
        try { validateImageUrl({ url: image.url }, config); }
        catch (error) { prepared.preview.issues.push(`${step.name}: ${error instanceof Error ? error.message : "The image host is unavailable."}`); }
      }
    }
    prepared.preview.issues = [...new Set(prepared.preview.issues)];
    return prepared;
  }
  async function route(
    request: Request,
    schedule: Schedule,
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;
    if (method === "GET" && pathname === "/health")
      return json({
        name: "Nonchalant",
        status: "ok",
        configured: config.configured,
        storage: config.storageBackend,
        providerStorage: "supabase",
      });
    if (method === "GET" && pathname === "/config")
      return json({
        supabaseUrl: config.supabaseUrl,
        supabasePublishableKey: config.publishableKey,
        configured: config.configured,
        mode: config.vercel ? "vercel" : "local",
      });
    if (method === "GET" && pathname === "/api/cron") {
      if (
        !isSecretEqual(
          request.headers.get("authorization"),
          `Bearer ${config.cronSecret}`,
        ) ||
        !config.cronSecret
      )
        throw new HttpError(401, "Recovery authorization is required.");
      await jobs.recover(schedule);
      return json({ scheduled: true });
    }
    if (method === "GET" && pathname === "/api/me") {
      const { user, admin } = await identity(request, false);
      return json({
        user,
        admin,
        setupRequired: !admin,
      });
    }
    if (method === "GET" && pathname === "/api/providers") {
      const { token } = await identity(request);
      const [providers, models] = await Promise.all([
        repository.listProviders(token),
        repository.listModels(token),
      ]);
      return json({
        providers: await Promise.all(
          providers.map(async (provider) => ({
            ...provider,
            connection: await vault.status(provider, token),
          })),
        ),
        models,
      });
    }
    const chainMatch = /^\/api\/chains(?:\/([^/]+))?(?:\/(preview|runs))?$/.exec(pathname);
    if (chainMatch) {
      const { token, user } = await identity(request);
      const [, rawId, action] = chainMatch;
      if (rawId && !UUID.test(rawId)) throw new HttpError(400, "Choose a valid chain UUID.");
      const id = rawId?.toLowerCase();
      if (method === "GET" && !action)
        return json(id ? { chain: await chainRepository.get(token, id) } : { chains: await chainRepository.list(token) });
      if (method === "POST" && !id && !action) {
        if (!(await store.rateLimit(`chains:${user.id}`, 30, 60000))) throw new HttpError(429, "Please wait before saving more chains.");
        return json({ saved: true, chain: await chainRepository.create(token, await body(request, 1400000)) }, 201);
      }
      if (method === "PUT" && id && !action) {
        if (!(await store.rateLimit(`chains:${user.id}`, 30, 60000))) throw new HttpError(429, "Please wait before saving more chains.");
        return json({ saved: true, chain: await chainRepository.update(token, id, await body(request, 1400000)) });
      }
      if (method === "POST" && id && action) {
        const input = validateChainRunInput(await body(request, 750000));
        if (!(await store.rateLimit(`${action}:${user.id}`, 20, 60000))) throw new HttpError(429, "Please wait before making more chain requests.");
        if (action === "preview") return json(await prepareChain(token, user.id, id, input).then((prepared) => prepared.preview));
        const job = await jobs.create({
          userId: user.id, token, idempotencyKey: idempotency(request, true),
          request: { kind: "chain", chainId: id, ...input },
          plan: async () => {
            const prepared = await prepareChain(token, user.id, id, input);
            if (prepared.preview.issues.length) throw new HttpError(422, prepared.preview.issues.join(" ").slice(0, 1000));
            return prepared.plan;
          },
        });
        scheduleJob(job, schedule);
        return json({ jobId: job.id }, 202);
      }
    }
    const providerMatch = /^\/api\/providers\/(\d+)\/key$/.exec(pathname);
    if (providerMatch && method === "PUT") {
      const { token, user } = await identity(request);
      if (!(await store.rateLimit(`keys:${user.id}`, 20, 60000)))
        throw new HttpError(429, "Please wait before changing more keys.");
      const provider = (await repository.listProviders(token)).find(
        (row) => row.id === positiveId(providerMatch[1]),
      );
      if (!provider)
        throw new HttpError(404, "The provider is missing or inaccessible.");
      const input = await body(request, 16384);
      fields(input, ["apiKey"]);
      return json({
        saved: true,
        connection: await vault.save(provider, input, token),
      });
    }
    const registryMatch = /^\/api\/(providers|models)(?:\/(\d+))?$/.exec(pathname);
    if (registryMatch && ["POST", "PATCH"].includes(method)) {
      const { token, user } = await identity(request);
      const [, kind, recordId] = registryMatch;
      if ((method === "POST" && recordId) || (method === "PATCH" && !recordId))
        throw new HttpError(400, "Choose the registry record to update.");
      const input = await body(request, 4096);
      fields(input, kind === "providers"
        ? ["name", "api_adapter", "api_base_url"]
        : ["name", "provider_model_id", "llm_provider_id", "is_temperature_supported"]);
      if (!(await store.rateLimit(`registry:${user.id}`, 30, 60000)))
        throw new HttpError(429, "Please wait before changing more registry records.");
      if (kind === "providers") {
        if ("api_adapter" in input || "api_base_url" in input) {
          if (!("api_adapter" in input) || !("api_base_url" in input))
            throw new HttpError(400, "Save the API format and base URL together in Model Registry.");
          if (!(input.api_adapter === null && input.api_base_url === null)) {
            const settings = validateProviderSettings({ adapter: input.api_adapter, baseUrl: input.api_base_url }, config.compatibleHosts);
            input.api_adapter = settings.adapter;
            input.api_base_url = settings.baseUrl;
          }
        }
        const provider = method === "POST"
          ? await repository.createProvider(token, user.id, input)
          : await repository.updateProvider(token, user.id, positiveId(recordId), input);
        return json({ saved: true, provider }, method === "POST" ? 201 : 200);
      }
      const model = method === "POST"
        ? await repository.createModel(token, user.id, input)
        : await repository.updateModel(token, user.id, positiveId(recordId), input);
      return json({ saved: true, model }, method === "POST" ? 201 : 200);
    }
    if (method === "GET" && pathname === "/api/models") {
      const { token } = await identity(request);
      return json({ models: await repository.listModels(token) });
    }
    if (method === "GET" && pathname === "/api/prompt-chains") {
      const { token } = await identity(request);
      return json({ chains: await repository.listPromptChains(token) });
    }
    if (method === "GET" && pathname === "/api/jobs") {
      const { user } = await identity(request);
      return json({ jobs: await jobs.list(user.id) });
    }
    if (method === "POST" && pathname === "/api/generate") {
      const { user, token } = await identity(request);
      const input = await body(request);
      fields(input, ["modelId", "prompt", "systemPrompt", "temperature"]);
      const modelId = positiveId(input.modelId);
      const prompt = text(input.prompt, "Prompt", 12000, true);
      const systemPrompt = text(input.systemPrompt, "System prompt", 12000);
      if (
        input.temperature !== undefined &&
        (typeof input.temperature !== "number" ||
          !Number.isFinite(input.temperature) ||
          input.temperature < 0 ||
          input.temperature > 2)
      )
        throw new HttpError(400, "Temperature must be between 0 and 2.");
      const temperature =
        typeof input.temperature === "number" ? input.temperature : null;
      if (!(await store.rateLimit(`generate:${user.id}`, 20, 60000)))
        throw new HttpError(
          429,
          "Please wait before starting more generations.",
        );
      const normalized = {
        kind: "test",
        modelId,
        prompt,
        systemPrompt,
        temperature,
      };
      const job = await jobs.create({
        userId: user.id,
        token,
        idempotencyKey: idempotency(request, false),
        request: normalized,
        plan: async () => {
          const model = await repository.getModel(token, modelId);
          return {
            kind: "test",
            imageIds: [],
            tasks: [
              {
                id: randomUUID(),
                imageId: null,
                image: {},
                input: prompt,
                steps: [
                  {
                    id: 1,
                    model,
                    systemPrompt,
                    userPrompt: prompt,
                    temperature,
                    includeImage: false,
                  },
                ],
              },
            ],
          };
        },
      });
      scheduleJob(job, schedule);
      return json({ jobId: job.id }, 202);
    }
    if (method === "POST" && pathname === "/pipeline/generate-captions") {
      const { user, token } = await identity(request);
      const input = await body(request);
      fields(input, [
        "studyId",
        "imageId",
        "studyImageSetId",
        "humorFlavorSlug",
      ]);
      const normalized: {
        studyId: number;
        imageId?: string;
        studyImageSetId?: number;
        humorFlavorSlug?: string;
      } = { studyId: positiveId(input.studyId) };
      if (Boolean(input.imageId) === Boolean(input.studyImageSetId))
        throw new HttpError(
          400,
          "Choose either one image or one study image set.",
        );
      if (input.imageId) {
        if (typeof input.imageId !== "string" || !UUID.test(input.imageId))
          throw new HttpError(400, "Choose a valid image UUID.");
        normalized.imageId = input.imageId.toLowerCase();
      } else normalized.studyImageSetId = positiveId(input.studyImageSetId);
      if (input.humorFlavorSlug !== undefined)
        normalized.humorFlavorSlug = text(
          input.humorFlavorSlug,
          "Humor flavor slug",
          120,
          true,
        ).trim();
      if (!(await store.rateLimit(`generate:${user.id}`, 20, 60000)))
        throw new HttpError(
          429,
          "Please wait before starting more generations.",
        );
      const job = await jobs.create({
        userId: user.id,
        token,
        idempotencyKey: idempotency(request, true),
        request: { kind: "caption", ...normalized },
        plan: () => repository.planCaptionJob(token, user.id, normalized),
      });
      scheduleJob(job, schedule);
      return json({ jobId: job.id }, 202);
    }
    const jobMatch =
      /^\/(?:api\/jobs|pipeline\/caption-job)\/([a-f0-9-]+)(?:\/(retry|advance))?$/.exec(
        pathname,
      );
    if (jobMatch) {
      const { user, token } = await identity(request);
      const [, id, operation] = jobMatch;
      if (!UUID.test(id))
        throw new HttpError(404, "This job could not be found.");
      if (method === "POST" && operation === "retry") {
        const job = await jobs.retry(id, user.id, token);
        scheduleJob(job, schedule);
        return json({ jobId: job.id }, 202);
      }
      if (
        (method === "GET" && !operation) ||
        (method === "POST" && operation === "advance")
      ) {
        const job = await jobs.get(id, user.id);
        scheduleJob(job, schedule);
        return json(publicJob(job));
      }
    }
    throw new HttpError(
      404,
      "This endpoint is not implemented by this Nonchalant app.",
    );
  }

  async function handle(
    request: Request,
    {
      schedule = (promise) => {
        void promise.catch(() => {});
      },
    }: HandleOptions = {},
  ): Promise<Response> {
    const origin = request.headers.get("origin");
    const ownOrigin = requestOrigin(request);
    const allowed =
      !origin || origin === ownOrigin || config.allowedOrigins.includes(origin);
    let response: Response;
    try {
      if (!allowed)
        throw new HttpError(403, "This application origin is not allowed.");
      if (request.method === "OPTIONS")
        response = new Response(null, { status: 204 });
      else response = await route(request, schedule);
    } catch (error) {
      const status =
        isStatusError(error) &&
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status < 600
          ? error.status
          : 500;
      response = json(
        {
          error:
            status === 500
              ? "The request could not be completed. Check local server configuration."
              : isStatusError(error)
                ? error.message.slice(0, 450)
                : "The request could not be completed.",
        },
        status,
      );
    }
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ${config.supabaseUrl}; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
    );
    if (origin && allowed) {
      response.headers.set("Access-Control-Allow-Origin", origin);
      response.headers.set("Vary", "Origin");
      response.headers.set(
        "Access-Control-Allow-Methods",
        "GET,POST,PUT,PATCH,OPTIONS",
      );
      response.headers.set(
        "Access-Control-Allow-Headers",
        "Authorization,Content-Type,Idempotency-Key",
      );
    }
    return response;
  }
  return { handle, jobs, store, config, close: () => store.close() };
}
