import { createHash, randomUUID } from "node:crypto";
import { PROVIDER_ADAPTERS, validateCompatibleBaseUrl } from "./providers";
import type {
  CaptionFlavor,
  CaptionPlan,
  CaptionPlanStep,
  CaptionPlanTask,
  CaptionRepository,
  ImageSource,
  ProviderAdapter,
  PromptChain,
  PromptChainStep,
  RegistryModel,
  RegistryModelInput,
  RegistryProvider,
  RegistryProviderInput,
  SupabaseUser,
} from "./contracts";

export type {
  CaptionPlan,
  CaptionPlanStep,
  CaptionPlanTask,
  CaptionPersistenceTask,
  RegistryModel,
  RegistryProvider,
  SupabaseUser,
} from "./contracts";

type Query = Record<string, string | number | boolean | null | undefined>;
interface RequestOptions {
  method?: string;
  query?: Query;
  body?: unknown;
  prefer?: string;
  registry?: "provider" | "model";
}
interface RepositoryOptions {
  url: string;
  publishableKey: string;
  fetchImpl?: typeof fetch;
}
interface IdRow {
  id: number;
}
interface ImageMappingRow extends IdRow {
  image_id: string;
}
interface SavedImage extends ImageSource {
  id: string;
}
interface MixRow extends IdRow {
  humor_flavor_id: number;
  caption_count: number;
}
interface SlugRow extends IdRow {
  slug: string;
}
interface FlavorStepRow extends IdRow {
  humor_flavor_id: number;
  humor_flavor_step_type_id: number;
  llm_input_type_id: number;
  llm_output_type_id: number;
  llm_model_id: number;
  llm_system_prompt: string | null;
  llm_user_prompt: string | null;
  llm_temperature: number | null;
  order_by: number;
  is_hidden: boolean;
}
interface SavedCaptionRow {
  id: string;
  image_id: string;
  humor_flavor_id: number;
  content: string;
  created_by_user_id: string;
}
interface CaptionInsert extends SavedCaptionRow {
  modified_by_user_id: string;
  is_public: boolean;
  metadata: { nonchalant: { jobId: string; taskId: string; index: number } };
}
interface StudyCaptionMapping extends IdRow {
  caption_id: string;
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 500;
const MAX_ROWS = 10000;
const PROVIDER_FIELDS = "id,name,api_adapter,api_base_url";
const MODEL_FIELDS =
  "id,name,provider_model_id,llm_provider_id,is_temperature_supported";
const IMAGE_FIELDS =
  "id,url,image_description,additional_context,celebrity_recognition";
const TEXT_INPUTS = new Set([
  "text",
  "string",
  "text-only",
  "plain-text",
  "previous",
  "previous-output",
  "previous-step-output",
  "llm-response",
]);
const IMAGE_INPUTS = new Set([
  "image",
  "image-url",
  "image-and-text",
  "text-and-image",
  "image-text",
  "text-image",
  "image-with-text",
  "text-with-image",
  "multimodal",
  "vision",
]);
const TEXT_OUTPUTS = new Set([
  "text",
  "string",
  "plain-text",
  "text-only",
  "json",
  "json-array",
  "json-object",
  "captions",
  "caption",
  "caption-list",
  "string-array",
  "array",
]);
const PROMPT_STEPS = new Set([
  "llm",
  "prompt",
  "general",
  "generate",
  "generation",
  "generate-text",
  "text-generation",
  "llm-prompt",
  "llm-response",
  "caption",
  "captions",
  "generate-captions",
  "caption-generation",
  "image-description",
  "describe-image",
  "vision",
]);

export class RepositoryError extends Error {
  status: number;
  constructor(message: string, status = 400, readonly missingRelation = false) {
    super(message);
    this.name = "RepositoryError";
    this.status = status;
  }
}

function positiveId(value: unknown, label: string): number {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    !/^\d+$/.test(String(value))
  )
    throw new RepositoryError(`Use a valid ${label}.`);
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new RepositoryError(`Use a valid ${label}.`);
  return id;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value))
    throw new RepositoryError(`Use a valid ${label}.`);
  return value.toLowerCase();
}

function slug(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}
function one<T>(rows: readonly T[], description: string): T {
  if (rows.length !== 1 || rows[0] === undefined)
    throw new RepositoryError(
      `${description} was not found or is not accessible to your account.`,
      404,
    );
  return rows[0];
}

function registryInput(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  const input = record(value);
  if (!input || Object.keys(input).some((key) => !allowed.includes(key)))
    throw new RepositoryError("Use the supported registry fields only.");
  return input;
}

function registryText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximum)
    throw new RepositoryError(`${label} must contain between 1 and ${maximum} characters.`);
  return value.trim();
}

function providerInput(value: unknown): RegistryProviderInput {
  const input = registryInput(value, ["name", "api_adapter", "api_base_url"]);
  const result: RegistryProviderInput = { name: registryText(input.name, "Provider name", 160) };
  if (!("api_adapter" in input) && !("api_base_url" in input)) return result;
  if (!("api_adapter" in input) || !("api_base_url" in input))
    throw new RepositoryError("Provide the API format and base URL together.");
  const { api_adapter: adapter, api_base_url: baseUrl } = input;
  if (adapter === null && baseUrl === null)
    return { ...result, api_adapter: null, api_base_url: null };
  if (typeof adapter !== "string" || !(PROVIDER_ADAPTERS as readonly string[]).includes(adapter))
    throw new RepositoryError("Choose a supported API format.");
  if (adapter !== "openai_compatible") {
    if (baseUrl !== null) throw new RepositoryError("Built-in API formats use their official provider endpoint.");
    return { ...result, api_adapter: adapter as ProviderAdapter, api_base_url: null };
  }
  if (typeof baseUrl !== "string" || !baseUrl.trim() || baseUrl.trim().length > 500)
    throw new RepositoryError("Enter a valid HTTPS API base URL of up to 500 characters.");
  let normalized: string;
  try {
    // The request boundary separately enforces the operator's hostname allowlist.
    normalized = validateCompatibleBaseUrl(baseUrl.trim(), [new URL(baseUrl.trim()).hostname]);
  } catch {
    throw new RepositoryError("Enter a valid HTTPS API base URL.");
  }
  return { ...result, api_adapter: adapter, api_base_url: normalized };
}

function modelInput(value: unknown): RegistryModelInput {
  const input = registryInput(value, [
    "name", "provider_model_id", "llm_provider_id", "is_temperature_supported",
  ]);
  if (typeof input.is_temperature_supported !== "boolean")
    throw new RepositoryError("Choose whether this model supports temperature.");
  return {
    name: registryText(input.name, "Model name", 160),
    provider_model_id: registryText(input.provider_model_id, "Provider model ID", 300),
    llm_provider_id: positiveId(input.llm_provider_id, "model provider"),
    is_temperature_supported: input.is_temperature_supported,
  };
}

function savedRegistryRow(
  value: unknown,
  kind: "provider" | "model",
  expectedId?: number,
): Record<string, unknown> {
  if (!Array.isArray(value))
    throw new RepositoryError("The registry returned an invalid save response.", 502);
  if (value.length === 0)
    throw new RepositoryError(
      expectedId === undefined
        ? `The saved ${kind} was not returned. Refresh the registry before trying again.`
        : `This ${kind} could not be updated. It may have been removed or your account may not have access. Refresh the registry and try again.`,
      expectedId === undefined ? 502 : 404,
    );
  const row = record(value[0]);
  if (
    value.length !== 1 || !row ||
    typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0 ||
    (expectedId !== undefined && row.id !== expectedId) ||
    typeof row.name !== "string" || !row.name.trim()
  ) throw new RepositoryError("The registry returned an invalid save response.", 502);
  return row;
}

function stableCaptionId(
  project: string,
  userId: string,
  jobId: string,
  taskId: string,
  index: number,
): string {
  const bytes = createHash("sha256")
    .update(
      JSON.stringify([
        "nonchalant-caption-v1",
        project,
        userId,
        jobId,
        taskId,
        index,
      ]),
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class SupabaseRepository implements CaptionRepository {
  readonly url: string;
  readonly publishableKey: string;
  readonly fetch: typeof fetch;
  constructor({ url, publishableKey, fetchImpl = fetch }: RepositoryOptions) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new RepositoryError("Configure a valid Supabase project URL.", 503);
    }
    if (
      (parsed.protocol !== "https:" &&
        !(
          parsed.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
        )) ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    )
      throw new RepositoryError(
        "Configure an HTTPS Supabase project origin.",
        503,
      );
    const key = String(publishableKey ?? "").trim();
    if (!key.startsWith("sb_publishable_")) {
      let role: unknown;
      try {
        role = record(
          JSON.parse(
            Buffer.from(key.split(".")[1], "base64url").toString(),
          ) as unknown,
        )?.role;
      } catch {
        /* Rejected below. */
      }
      if (role !== "anon")
        throw new RepositoryError(
          "Configure a public Supabase publishable or anon key. Privileged keys are not supported.",
          503,
        );
    }
    this.url = parsed.origin;
    this.publishableKey = key;
    this.fetch = fetchImpl;
  }

  async request(
    token: string,
    path: string,
    { method = "GET", query = {}, body, prefer, registry }: RequestOptions = {},
  ): Promise<unknown> {
    if (
      typeof token !== "string" ||
      !token ||
      token.length > 16384 ||
      /\s/.test(token)
    )
      throw new RepositoryError("Sign in before using Nonchalant.", 401);
    const url = new URL(path, this.url);
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(key, String(value));
    let response: Response;
    try {
      response = await this.fetch(url, {
        method,
        headers: {
          apikey: this.publishableKey,
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(prefer ? { Prefer: prefer } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new RepositoryError(
        "The Supabase project could not be reached. Please try again.",
        503,
      );
    }
    if (!response.ok) {
      // Do not echo upstream bodies, which can contain user data or SQL details.
      let code: unknown;
      if (registry || method === "GET") {
        try {
          const detail = await response.text();
          if (detail.length <= 65536) code = record(JSON.parse(detail))?.code;
        } catch { /* Only known error codes are used; upstream messages stay private. */ }
      }
      const missingRelation = method === "GET" && (code === "PGRST205" || code === "42P01");
      if (registry) {
        if (response.status === 403 || (response.status !== 401 && code === "42501"))
          throw new RepositoryError("Your account does not have permission to manage this registry.", 403);
        if (response.status !== 401 && (code === "23505" || (response.status === 409 && code !== "23503")))
          throw new RepositoryError(
            registry === "model"
              ? "This model ID is already registered for that provider."
              : "A provider with this name already exists.",
            409,
          );
        if (response.status !== 401 && code === "23503")
          throw new RepositoryError(
            "The provider or your user profile could not be found. Refresh the registry and try again.",
            400,
          );
        if (response.status !== 401 && (code === "23514" || code === "22P02"))
          throw new RepositoryError("Check the registry fields and try again.", 400);
      }
      if (response.status === 401)
        throw new RepositoryError(
          "Your session has expired. Sign in again and retry.",
          401,
        );
      if (response.status === 403)
        throw new RepositoryError(
          "Your account does not have permission for this registry operation.",
          403,
        );
      if (response.status === 404 || response.status === 406)
        throw new RepositoryError(
          "The required Chucklesome database tables or records are unavailable. Check this project’s schema and permissions.",
          503,
          missingRelation,
        );
      throw new RepositoryError(
        `The Chucklesome database rejected ${method === "GET" ? "a read" : "a save"} (${response.status}). Check its schema and signed-in user permissions.`,
        502,
        missingRelation,
      );
    }
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    if (text.length > 8 * 1024 * 1024)
      throw new RepositoryError(
        "The database response exceeded the supported size.",
        502,
      );
    try {
      return JSON.parse(text);
    } catch {
      throw new RepositoryError(
        "The database returned an invalid response.",
        502,
      );
    }
  }

  async rows<Row extends object = Record<string, unknown>>(
    token: string,
    table: string,
    query: Query = {},
    { maxRows = MAX_ROWS }: { maxRows?: number } = {},
  ): Promise<Row[]> {
    const result: Row[] = [];
    for (let offset = 0; offset <= maxRows; offset += PAGE_SIZE) {
      const page = await this.request(token, `/rest/v1/${table}`, {
        query: {
          select: "*",
          order: "id.asc",
          ...query,
          offset,
          limit: Math.min(PAGE_SIZE, maxRows + 1 - offset),
        },
      });
      if (!Array.isArray(page))
        throw new RepositoryError(`The ${table} response was invalid.`, 502);
      result.push(...(page as Row[]));
      if (result.length > maxRows)
        throw new RepositoryError(
          `This request contains too many ${table} records. Split it into smaller jobs.`,
          413,
        );
      if (page.length < Math.min(PAGE_SIZE, maxRows + 1 - offset))
        return result;
    }
    return result;
  }

  async verifyUser(token: string): Promise<SupabaseUser> {
    const user = record(await this.request(token, "/auth/v1/user"));
    if (
      !user ||
      typeof user.id !== "string" ||
      !UUID.test(user.id) ||
      user.is_anonymous === true
    )
      throw new RepositoryError(
        "Sign in with a registered Supabase account.",
        401,
      );
    return {
      id: user.id.toLowerCase(),
      email: typeof user.email === "string" ? user.email : null,
    };
  }

  listProviders(token: string): Promise<RegistryProvider[]> {
    return this.rows<RegistryProvider>(token, "llm_providers", {
      select: PROVIDER_FIELDS,
    });
  }
  listModels(token: string): Promise<RegistryModel[]> {
    return this.rows<RegistryModel>(token, "llm_models", {
      select: MODEL_FIELDS,
    });
  }

  async listPromptChains(token: string): Promise<PromptChain[]> {
    const rawFlavors = await this.rows(token, "humor_flavors", { select: "id,slug" }, { maxRows: 2000 });
    const malformed = () => new RepositoryError("The prompt chain catalog returned an invalid record. Refresh and try again.", 502);
    const idOf = (value: unknown): number => {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw malformed();
      return value;
    };
    const flavors = rawFlavors.map((value) => {
      const row = record(value);
      if (!row || typeof row.slug !== "string") throw malformed();
      return { id: idOf(row.id), slug: row.slug };
    });
    if (new Set(flavors.map((flavor) => flavor.id)).size !== flavors.length) throw malformed();
    if (!flavors.length) return [];
    const readSteps = async (): Promise<Record<string, unknown>[]> => {
      const batches: Promise<Record<string, unknown>[]>[] = [];
      for (let offset = 0; offset < flavors.length; offset += 100) batches.push(this.rows(token, "humor_flavor_steps", {
        select: "id,humor_flavor_id,humor_flavor_step_type_id,llm_input_type_id,llm_output_type_id,llm_model_id,llm_system_prompt,llm_user_prompt,llm_temperature,order_by,is_hidden",
        humor_flavor_id: `in.(${flavors.slice(offset, offset + 100).map((flavor) => flavor.id).join(",")})`,
        order: "order_by.asc,id.asc",
      }));
      const results = await Promise.allSettled(batches);
      const failed = results.filter((result) => result.status === "rejected");
      for (const result of failed)
        if (!(result.reason instanceof RepositoryError) || !result.reason.missingRelation) throw result.reason;
      if (failed.length) throw failed[0].reason;
      const rows = (await Promise.all(batches)).flat();
      if (rows.length > 20000)
        throw new RepositoryError("The prompt chain catalog contains more than 20,000 steps. Reduce the catalog before loading it.", 413);
      return rows;
    };
    const reads = [
      this.listModels(token),
      readSteps(),
      this.rows(token, "llm_input_types", { select: "id,slug" }, { maxRows: 100 }),
      this.rows(token, "llm_output_types", { select: "id,slug" }, { maxRows: 100 }),
      this.rows(token, "humor_flavor_step_types", { select: "id,slug" }, { maxRows: 100 }),
      this.rows(token, "humor_flavor_mix", { select: "id,humor_flavor_id,caption_count" }, { maxRows: 100 }),
    ] as const;
    // Inspect every read before choosing a setup fallback. A missing relation
    // must never hide a concurrent authentication, network or permission error.
    const settled = await Promise.allSettled(reads);
    if (settled[0].status === "rejected") throw settled[0].reason;
    const failures = settled.filter((result) => result.status === "rejected");
    for (const failure of failures)
      if (!(failure.reason instanceof RepositoryError) || !failure.reason.missingRelation)
        throw failure.reason;
    if (failures.length) return flavors.sort((a, b) => a.id - b.id).map((flavor) => ({
      id: flavor.id, slug: flavor.slug.slice(0, 200), captionCount: 1, inMix: false, steps: [],
      issues: ["Prompt chain storage is not set up in this Supabase project. Create the chain tables here or connect the project that contains your Chucklesome chains."],
    }));
    const [models, rawSteps, rawInputs, rawOutputs, rawTypes, rawMix] = await Promise.all(reads);
    const lookup = (values: Record<string, unknown>[]): Map<number, string> => new Map(values.map((value) => {
      const row = record(value);
      if (!row || typeof row.slug !== "string" || row.slug.length > 200) throw malformed();
      return [idOf(row.id), slug(row.slug)];
    }));
    const inputs = lookup(rawInputs), outputs = lookup(rawOutputs), types = lookup(rawTypes);
    const modelMap = new Map(models.map((model) => {
      const row = record(model);
      if (!row) throw malformed();
      return [idOf(row.id), model];
    }));
    const counts = new Map<number, number>();
    let invalidMix = false;
    for (const value of rawMix) {
      const row = record(value);
      if (!row) throw malformed();
      const flavorId = idOf(row.humor_flavor_id), count = Number(row.caption_count);
      if (!Number.isSafeInteger(count) || count < 0 || count > 50) invalidMix = true;
      else if (count) counts.set(flavorId, (counts.get(flavorId) ?? 0) + count);
    }
    const stepsByFlavor = new Map<number, Record<string, unknown>[]>();
    const stepIds = new Set<number>();
    for (const value of rawSteps) {
      const row = record(value);
      if (!row) throw malformed();
      const id = idOf(row.id), flavorId = idOf(row.humor_flavor_id);
      if (stepIds.has(id)) throw malformed();
      stepIds.add(id);
      const grouped = stepsByFlavor.get(flavorId) ?? [];
      grouped.push(row);
      stepsByFlavor.set(flavorId, grouped);
    }
    return flavors.sort((a, b) => a.id - b.id).map((flavor) => {
      const issues: string[] = [];
      if (!flavor.slug.trim() || flavor.slug !== flavor.slug.trim() || flavor.slug.length > 120 || /[\x00-\x1f]/.test(flavor.slug))
        issues.push("Choose a nonempty flavor slug of up to 120 characters.");
      if (invalidMix) issues.push("The humor mix contains an invalid caption count. Correct the mix before running chains.");
      const captionCount = counts.get(flavor.id) ?? 1;
      if (captionCount > 50) issues.push("This chain requests more than 50 captions per image.");
      const rows = (stepsByFlavor.get(flavor.id) ?? []).sort((a, b) => {
        const left = typeof a.order_by === "number" && Number.isFinite(a.order_by) ? a.order_by : Infinity;
        const right = typeof b.order_by === "number" && Number.isFinite(b.order_by) ? b.order_by : Infinity;
        return left - right || Number(a.id) - Number(b.id);
      });
      if (!rows.length || rows.length > 20) issues.push("A chain needs between 1 and 20 prompt steps.");
      const steps = rows.map((row, index): PromptChainStep => {
        const stepIssues: string[] = [];
        const modelId = typeof row.llm_model_id === "number" && Number.isSafeInteger(row.llm_model_id) && row.llm_model_id > 0 ? row.llm_model_id : 0;
        const model = modelMap.get(modelId);
        if (!model || typeof model.provider_model_id !== "string" || !model.provider_model_id.trim())
          stepIssues.push("Choose an available registered model.");
        const inputType = inputs.get(typeof row.llm_input_type_id === "number" ? row.llm_input_type_id : NaN) ?? "missing";
        const outputType = outputs.get(typeof row.llm_output_type_id === "number" ? row.llm_output_type_id : NaN) ?? "missing";
        const stepType = types.get(typeof row.humor_flavor_step_type_id === "number" ? row.humor_flavor_step_type_id : NaN) ?? "missing";
        if (!TEXT_INPUTS.has(inputType) && !IMAGE_INPUTS.has(inputType)) stepIssues.push("This input type is not supported by Nonchalant.");
        if (!TEXT_OUTPUTS.has(outputType)) stepIssues.push("This output type is not supported by Nonchalant.");
        if (!PROMPT_STEPS.has(stepType)) stepIssues.push("This step type is not supported by Nonchalant.");
        const systemPrompt = typeof row.llm_system_prompt === "string" ? row.llm_system_prompt : "";
        const userPrompt = typeof row.llm_user_prompt === "string" ? row.llm_user_prompt : "";
        if ((row.llm_system_prompt !== null && typeof row.llm_system_prompt !== "string") ||
          (row.llm_user_prompt !== null && typeof row.llm_user_prompt !== "string") ||
          !`${systemPrompt}${userPrompt}`.trim() || systemPrompt.length + userPrompt.length > 64000)
          stepIssues.push("Provide nonempty prompts totaling no more than 64,000 characters.");
        for (const prompt of [systemPrompt, userPrompt]) {
          for (const match of prompt.matchAll(/\{\{([^{}]+)\}\}/g)) {
            const placeholder = match[1].trim();
            if (!/^(image_description|additional_context|previous|input|step:\d+)$/.test(placeholder))
              stepIssues.push("This prompt contains an unsupported placeholder.");
            else if (placeholder.startsWith("step:") && (Number(placeholder.slice(5)) < 1 || Number(placeholder.slice(5)) > index))
              stepIssues.push("This prompt refers to an unavailable earlier step.");
          }
        }
        const rawTemperature = model?.is_temperature_supported ? row.llm_temperature : null;
        let temperature: number | null = null;
        if (rawTemperature !== null) {
          if (typeof rawTemperature !== "number" || !Number.isFinite(rawTemperature) || rawTemperature < 0 || rawTemperature > 2)
            stepIssues.push("Temperature must be between 0 and 2.");
          else temperature = rawTemperature;
        }
        const order = typeof row.order_by === "number" && Number.isFinite(row.order_by) ? row.order_by : 0;
        if (typeof row.order_by !== "number" || !Number.isFinite(row.order_by)) stepIssues.push("Choose a valid step order.");
        const uniqueIssues = [...new Set(stepIssues)];
        if (uniqueIssues.length) issues.push(`Step ${index + 1} needs attention.`);
        return {
          id: idOf(row.id), order, modelId,
          systemPrompt: systemPrompt.slice(0, 64000), userPrompt: userPrompt.slice(0, 64000),
          temperature, inputType, outputType, stepType, hidden: row.is_hidden === true, issues: uniqueIssues,
        };
      });
      return { id: flavor.id, slug: flavor.slug.slice(0, 200), captionCount, inMix: counts.has(flavor.id), steps, issues };
    });
  }
  async getModel(token: string, id: number | string): Promise<RegistryModel> {
    return one(
      await this.rows<RegistryModel>(
        token,
        "llm_models",
        { select: MODEL_FIELDS, id: `eq.${positiveId(id, "model ID")}` },
        { maxRows: 1 },
      ),
      "The model",
    );
  }

  async createProvider(token: string, userId: string, input: unknown): Promise<RegistryProvider> {
    return this.saveProvider(token, userId, input);
  }

  async updateProvider(token: string, userId: string, id: number, input: unknown): Promise<RegistryProvider> {
    return this.saveProvider(token, userId, input, positiveId(id, "provider ID"));
  }

  private async saveProvider(
    token: string, userId: string, input: unknown, id?: number,
  ): Promise<RegistryProvider> {
    const actor = uuid(userId, "user ID");
    const payload = providerInput(input);
    const result = await this.request(token, "/rest/v1/llm_providers", {
      method: id === undefined ? "POST" : "PATCH",
      query: { select: PROVIDER_FIELDS, ...(id !== undefined ? { id: `eq.${id}` } : {}) },
      prefer: "return=representation",
      registry: "provider",
      body: {
        ...payload,
        ...(id === undefined ? { created_by_user_id: actor } : {}),
        modified_by_user_id: actor,
      },
    });
    const row = savedRegistryRow(result, "provider", id);
    let metadata: RegistryProviderInput;
    try {
      metadata = providerInput({ name: row.name, api_adapter: row.api_adapter, api_base_url: row.api_base_url });
    } catch {
      throw new RepositoryError("The registry returned an invalid save response.", 502);
    }
    if (("api_adapter" in payload) &&
      (metadata.api_adapter !== payload.api_adapter || metadata.api_base_url !== payload.api_base_url))
      throw new RepositoryError("The registry did not confirm the provider API settings. Refresh before trying again.", 502);
    return { id: row.id as number, ...metadata };
  }

  async createModel(token: string, userId: string, input: unknown): Promise<RegistryModel> {
    return this.saveModel(token, userId, input);
  }

  async updateModel(token: string, userId: string, id: number, input: unknown): Promise<RegistryModel> {
    return this.saveModel(token, userId, input, positiveId(id, "model ID"));
  }

  private async saveModel(
    token: string, userId: string, input: unknown, id?: number,
  ): Promise<RegistryModel> {
    const actor = uuid(userId, "user ID");
    const payload = modelInput(input);
    const result = await this.request(token, "/rest/v1/llm_models", {
      method: id === undefined ? "POST" : "PATCH",
      query: { select: MODEL_FIELDS, ...(id !== undefined ? { id: `eq.${id}` } : {}) },
      prefer: "return=representation",
      registry: "model",
      body: {
        ...payload,
        ...(id === undefined ? { created_by_user_id: actor } : {}),
        modified_by_user_id: actor,
      },
    });
    const row = savedRegistryRow(result, "model", id);
    if (
      typeof row.provider_model_id !== "string" || !row.provider_model_id.trim() ||
      typeof row.llm_provider_id !== "number" || !Number.isSafeInteger(row.llm_provider_id) || row.llm_provider_id <= 0 ||
      typeof row.is_temperature_supported !== "boolean"
    ) throw new RepositoryError("The registry returned an invalid save response.", 502);
    return {
      id: row.id as number,
      name: row.name as string,
      provider_model_id: row.provider_model_id,
      llm_provider_id: row.llm_provider_id,
      is_temperature_supported: row.is_temperature_supported,
    };
  }

  async planCaptionJob(
    token: string,
    userId: string,
    value: unknown,
  ): Promise<CaptionPlan> {
    const request = record(value);
    uuid(userId, "user ID");
    if (
      !request ||
      typeof request !== "object" ||
      Array.isArray(request) ||
      Object.keys(request).some(
        (key) =>
          ![
            "studyId",
            "imageId",
            "studyImageSetId",
            "humorFlavorSlug",
          ].includes(key),
      )
    )
      throw new RepositoryError(
        "Use a study and either one image ID or an image set.",
      );
    const studyId = positiveId(request.studyId, "study ID");
    if (
      (request.imageId !== undefined) ===
      (request.studyImageSetId !== undefined)
    )
      throw new RepositoryError(
        "Choose one image ID or one image set, not both.",
      );
    one(
      await this.rows<IdRow>(
        token,
        "studies",
        { select: "id", id: `eq.${studyId}` },
        { maxRows: 1 },
      ),
      "The study",
    );
    let imageIds: string[];
    if (request.imageId !== undefined)
      imageIds = [uuid(request.imageId, "image ID")];
    else {
      const setId = positiveId(request.studyImageSetId, "image set ID");
      one(
        await this.rows<IdRow>(
          token,
          "study_image_sets",
          { select: "id", id: `eq.${setId}` },
          { maxRows: 1 },
        ),
        "The image set",
      );
      const mappings = await this.rows<ImageMappingRow>(
        token,
        "study_image_set_image_mappings",
        { select: "id,image_id", study_image_set_id: `eq.${setId}` },
        { maxRows: 100 },
      );
      imageIds = [
        ...new Set(
          mappings.map((mapping) => uuid(mapping.image_id, "saved image ID")),
        ),
      ];
    }
    if (!imageIds.length)
      throw new RepositoryError("The selected image set has no images.");
    const images = await this.rows<SavedImage>(
      token,
      "images",
      { select: IMAGE_FIELDS, id: `in.(${imageIds.join(",")})` },
      { maxRows: 100 },
    );
    const imageMap = new Map(images.map((image) => [image.id, image]));
    if (imageIds.some((id) => !imageMap.has(id)))
      throw new RepositoryError(
        "An image is unavailable or not accessible to your account.",
        404,
      );

    const explicitFlavor = request.humorFlavorSlug !== undefined;
    const flavorSlug = String(request.humorFlavorSlug ?? "").trim();
    if (
      explicitFlavor &&
      (!flavorSlug || flavorSlug.length > 120 || /[\x00-\x1f]/.test(flavorSlug))
    )
      throw new RepositoryError("Choose a valid humor flavor slug.");
    const mix = await this.rows<MixRow>(
      token,
      "humor_flavor_mix",
      { select: "id,humor_flavor_id,caption_count" },
      { maxRows: 100 },
    );
    const counts = new Map<number, number>();
    for (const item of mix) {
      const id = positiveId(item.humor_flavor_id, "saved humor flavor ID");
      const count = Number(item.caption_count);
      if (!Number.isSafeInteger(count) || count < 0 || count > 50)
        throw new RepositoryError(
          "The humor mix contains an unsupported caption count.",
          422,
        );
      if (count) counts.set(id, (counts.get(id) ?? 0) + count);
    }
    let flavors: CaptionFlavor[];
    if (explicitFlavor)
      flavors = [
        one(
          await this.rows<CaptionFlavor>(
            token,
            "humor_flavors",
            { select: "id,slug", slug: `eq.${flavorSlug}` },
            { maxRows: 1 },
          ),
          "The humor flavor",
        ),
      ];
    else {
      if (!counts.size)
        throw new RepositoryError(
          "Configure a humor mix or select an explicit humor flavor before generating captions.",
          422,
        );
      flavors = await this.rows<CaptionFlavor>(
        token,
        "humor_flavors",
        { select: "id,slug", id: `in.(${[...counts.keys()].join(",")})` },
        { maxRows: 20 },
      );
      if (flavors.length !== counts.size)
        throw new RepositoryError(
          "A flavor in the humor mix is unavailable or not accessible.",
          422,
        );
    }
    if (imageIds.length * flavors.length > 40)
      throw new RepositoryError(
        "A caption job supports at most 40 image/flavor tasks. Split this job.",
        413,
      );
    const [models, stepRows, inputRows, outputRows, typeRows] =
      await Promise.all([
        this.listModels(token),
        this.rows<FlavorStepRow>(
          token,
          "humor_flavor_steps",
          {
            select:
              "id,humor_flavor_id,humor_flavor_step_type_id,llm_input_type_id,llm_output_type_id,llm_model_id,llm_system_prompt,llm_user_prompt,llm_temperature,order_by,is_hidden",
            humor_flavor_id: `in.(${flavors.map((flavor) => flavor.id).join(",")})`,
            order: "order_by.asc,id.asc",
          },
          { maxRows: 400 },
        ),
        this.rows<SlugRow>(
          token,
          "llm_input_types",
          { select: "id,slug" },
          { maxRows: 100 },
        ),
        this.rows<SlugRow>(
          token,
          "llm_output_types",
          { select: "id,slug" },
          { maxRows: 100 },
        ),
        this.rows<SlugRow>(
          token,
          "humor_flavor_step_types",
          { select: "id,slug" },
          { maxRows: 100 },
        ),
      ]);
    const modelMap = new Map(models.map((model) => [model.id, model]));
    const inputMap = new Map(
      inputRows.map((item) => [item.id, slug(item.slug)]),
    );
    const outputMap = new Map(
      outputRows.map((item) => [item.id, slug(item.slug)]),
    );
    const typeMap = new Map(typeRows.map((item) => [item.id, slug(item.slug)]));
    const stepsByFlavor = new Map<number, CaptionPlanStep[]>();
    for (const flavor of flavors) {
      const rows = stepRows.filter(
        (step) => step.humor_flavor_id === flavor.id,
      );
      if (!rows.length || rows.length > 20)
        throw new RepositoryError(
          `Flavor ${flavor.slug} needs between 1 and 20 supported prompt steps.`,
          422,
        );
      const steps = rows.map((step) => {
        const inputType = inputMap.get(step.llm_input_type_id);
        const outputType = outputMap.get(step.llm_output_type_id);
        const stepType = typeMap.get(step.humor_flavor_step_type_id);
        if (
          inputType === undefined ||
          (!TEXT_INPUTS.has(inputType) && !IMAGE_INPUTS.has(inputType))
        )
          throw new RepositoryError(
            `Unsupported input type '${inputType ?? "missing"}' in flavor ${flavor.slug}. Use a text or image-and-text input.`,
            422,
          );
        if (outputType === undefined || !TEXT_OUTPUTS.has(outputType))
          throw new RepositoryError(
            `Unsupported output type '${outputType ?? "missing"}' in flavor ${flavor.slug}. This backend supports text and JSON output.`,
            422,
          );
        if (stepType === undefined || !PROMPT_STEPS.has(stepType))
          throw new RepositoryError(
            `Unsupported step type '${stepType ?? "missing"}' in flavor ${flavor.slug}. This backend runs prompt-based LLM steps.`,
            422,
          );
        const model = modelMap.get(step.llm_model_id);
        if (!model || !String(model.provider_model_id ?? "").trim())
          throw new RepositoryError(
            `A model in flavor ${flavor.slug} is unavailable.`,
            422,
          );
        const systemPrompt = step.llm_system_prompt ?? "";
        const userPrompt = step.llm_user_prompt ?? "";
        if (
          typeof systemPrompt !== "string" ||
          typeof userPrompt !== "string" ||
          !`${systemPrompt}${userPrompt}`.trim() ||
          systemPrompt.length + userPrompt.length > 64000
        )
          throw new RepositoryError(
            `A prompt in flavor ${flavor.slug} is empty or exceeds 64,000 characters.`,
            422,
          );
        const temperature = model.is_temperature_supported
          ? step.llm_temperature
          : null;
        if (
          temperature !== null &&
          (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
        )
          throw new RepositoryError(
            `A temperature in flavor ${flavor.slug} is invalid.`,
            422,
          );
        return {
          id: step.id,
          model,
          systemPrompt,
          userPrompt,
          temperature,
          includeImage: IMAGE_INPUTS.has(inputType),
          outputType,
          stepType,
        };
      });
      stepsByFlavor.set(flavor.id, steps);
    }
    const tasks: CaptionPlanTask[] = imageIds.flatMap((imageId) =>
      flavors.map((flavor) => {
        const captionCount = counts.get(flavor.id) ?? 1;
        if (captionCount > 50)
          throw new RepositoryError(
            `Flavor ${flavor.slug} requests too many captions.`,
            422,
          );
        const image = imageMap.get(imageId);
        const steps = stepsByFlavor.get(flavor.id);
        if (!image || !steps)
          throw new RepositoryError(
            "A planned image or flavor is unavailable.",
            422,
          );
        return {
          id: randomUUID(),
          studyId,
          imageId,
          flavor,
          captionCount,
          image,
          steps,
        };
      }),
    );
    return { kind: "caption", studyId, imageIds, tasks };
  }

  async saveCaptionResults(
    token: string,
    userId: string,
    task: unknown,
    strings: unknown,
    { jobId }: { jobId: string },
  ): Promise<string[]> {
    const taskValue = record(task);
    const flavor = record(taskValue?.flavor);
    const values: unknown[] = Array.isArray(strings) ? strings : [];
    userId = uuid(userId, "user ID");
    jobId = uuid(jobId, "job ID");
    const taskId = uuid(taskValue?.id, "task ID");
    const imageId = uuid(taskValue?.imageId, "image ID");
    const studyId = positiveId(taskValue?.studyId, "study ID");
    const flavorId = positiveId(flavor?.id, "humor flavor ID");
    if (
      !Array.isArray(strings) ||
      !values.length ||
      values.length > 50 ||
      values.some(
        (value) =>
          typeof value !== "string" || !value.trim() || value.length > 10000,
      )
    )
      throw new RepositoryError("The generated caption list is invalid.", 422);
    const audit = { created_by_user_id: userId, modified_by_user_id: userId };
    const captions: CaptionInsert[] = (values as string[]).map(
      (content, index) => ({
        id: stableCaptionId(this.url, userId, jobId, taskId, index),
        image_id: imageId,
        humor_flavor_id: flavorId,
        content: content.trim(),
        is_public: false,
        ...audit,
        metadata: { nonchalant: { jobId, taskId, index } },
      }),
    );
    const ids = captions.map((caption) => caption.id);
    const query = {
      select: "id,image_id,humor_flavor_id,content,created_by_user_id",
      id: `in.(${ids.join(",")})`,
    };
    const existing = await this.rows<SavedCaptionRow>(
      token,
      "captions",
      query,
      { maxRows: 50 },
    );
    const expected = new Map(captions.map((caption) => [caption.id, caption]));
    const matches = (
      actual: SavedCaptionRow | undefined,
      caption: CaptionInsert | undefined,
    ): boolean =>
      Boolean(
        actual &&
          caption &&
          actual.image_id === imageId &&
          actual.humor_flavor_id === flavorId &&
          actual.created_by_user_id === userId &&
          actual.content === caption.content,
      );
    if (
      existing.some(
        (actual) =>
          !expected.has(actual.id) || !matches(actual, expected.get(actual.id)),
      )
    )
      throw new RepositoryError(
        "A saved caption is unavailable or changed. Existing records were not overwritten; review the job before retrying.",
        409,
      );
    const present = new Set(existing.map((caption) => caption.id));
    const missing = captions.filter((caption) => !present.has(caption.id));
    if (missing.length)
      await this.request(token, "/rest/v1/captions", {
        method: "POST",
        query: { on_conflict: "id" },
        prefer: "resolution=ignore-duplicates,return=minimal",
        body: missing,
      });
    const saved = await this.rows<SavedCaptionRow>(token, "captions", query, {
      maxRows: 50,
    });
    const byId = new Map(saved.map((caption) => [caption.id, caption]));
    for (const caption of captions) {
      const actual = byId.get(caption.id);
      if (!matches(actual, caption))
        throw new RepositoryError(
          "A saved caption is unavailable or changed. Existing records were not overwritten; review the job before retrying.",
          409,
        );
    }
    // Serialize saves for a task at the job-store layer. No unverified unique
    // constraint on (study_id, caption_id) is assumed by this adapter.
    const mappingQuery = {
      select: "id,caption_id",
      study_id: `eq.${studyId}`,
      caption_id: `in.(${ids.join(",")})`,
    };
    const mappings = await this.rows<StudyCaptionMapping>(
      token,
      "study_caption_mappings",
      mappingQuery,
      { maxRows: 100 },
    );
    const mapped = new Set(mappings.map((mapping) => mapping.caption_id));
    const toMap = ids
      .filter((id) => !mapped.has(id))
      .map((captionId) => ({
        study_id: studyId,
        caption_id: captionId,
        ...audit,
      }));
    if (toMap.length)
      await this.request(token, "/rest/v1/study_caption_mappings", {
        method: "POST",
        prefer: "return=minimal",
        body: toMap,
      });
    const confirmed = await this.rows<StudyCaptionMapping>(
      token,
      "study_caption_mappings",
      mappingQuery,
      { maxRows: 100 },
    );
    const confirmedIds = new Set(
      confirmed.map((mapping) => mapping.caption_id),
    );
    if (ids.some((id) => !confirmedIds.has(id)))
      throw new RepositoryError(
        "Captions were saved, but their study links could not be confirmed. Retry this task to finish linking them.",
        502,
      );
    return ids;
  }
}
