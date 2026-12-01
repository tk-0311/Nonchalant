import { HttpError, UUID } from "./errors";
import { SupabaseRepository } from "./supabase";
import type { ChainDefinition, ChainImage, ChainInput, ChainStepDefinition } from "../shared/chains";

type Row = Record<string, unknown>;
const CHAIN_FIELDS = "id,name,description,revision,created_at,updated_at,nonchalant_chain_steps(id,name,position,model_id,system_prompt,user_prompt,input_mode,output_format,purpose,description_policy,temperature)";
const STEP_FIELDS = ["id", "name", "modelId", "systemPrompt", "userPrompt", "inputMode", "outputFormat", "purpose", "descriptionPolicy", "temperature"];
const object = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

function fields(value: unknown, allowed: readonly string[], label: string): Row {
  if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    throw new HttpError(400, `Use only the supported ${label} fields.`);
  return value;
}
function string(value: unknown, label: string, maximum: number, required = false, trim = false): string {
  if (typeof value !== "string" || value.length > maximum || (required && !value.trim()) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value))
    throw new HttpError(400, `${label} must contain ${required ? "1" : "0"}–${maximum} characters.`);
  return trim ? value.trim() : value;
}
function id(value: unknown, label = "chain ID"): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, `Choose a valid ${label}.`);
  return value.toLowerCase();
}
function positive(value: unknown, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new HttpError(400, `Choose a valid ${label}.`);
  return value;
}
function template(value: string, position: number): void {
  const remaining = value.replace(/\{\{([^{}]+)\}\}/g, (_match, source: string) => {
    const key = source.trim();
    if (/^(input|previous|image_description|additional_context)$/.test(key) ||
      (/^var:[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && !["constructor", "prototype"].includes(key.slice(4)))) return "";
    if (/^step:[1-9][0-9]*$/.test(key) && Number(key.slice(5)) <= position) return "";
    throw new HttpError(400, `Step ${position + 1} has an unknown placeholder or a reference to a step that has not run yet.`);
  });
  if (remaining.includes("{{") || remaining.includes("}}"))
    throw new HttpError(400, `Step ${position + 1} has an incomplete template placeholder.`);
}

export function validateChainInput(value: unknown): ChainInput {
  const input = fields(value, ["name", "description", "steps", "expectedRevision"], "chain");
  const name = string(input.name, "Chain name", 160, true, true);
  const description = string(input.description, "Chain description", 2000);
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 20)
    throw new HttpError(400, "A chain needs between 1 and 20 steps.");
  const ids = new Set<string>();
  const steps = input.steps.map((value, index): ChainStepDefinition => {
    const step = fields(value, STEP_FIELDS, "step");
    const stepId = id(step.id, "step ID");
    if (ids.has(stepId)) throw new HttpError(400, "Each step must have a different ID.");
    ids.add(stepId);
    const stepName = string(step.name, `Step ${index + 1} name`, 160, true, true);
    const systemPrompt = string(step.systemPrompt, "System prompt", 64000);
    const userPrompt = string(step.userPrompt, "User prompt", 64000);
    if (!`${systemPrompt}${userPrompt}`.trim() || systemPrompt.length + userPrompt.length > 64000)
      throw new HttpError(400, `Step ${index + 1} needs nonempty prompts totaling no more than 64,000 characters.`);
    template(systemPrompt, index); template(userPrompt, index);
    if (step.inputMode !== "text" && step.inputMode !== "image") throw new HttpError(400, "Choose text or image input for each step.");
    if (step.outputFormat !== "text" && step.outputFormat !== "json") throw new HttpError(400, "Choose text or JSON output for each step.");
    if (step.purpose !== "general" && step.purpose !== "image_description") throw new HttpError(400, "Choose a supported step purpose.");
    if (!["always", "if_missing", "saved_only"].includes(String(step.descriptionPolicy))) throw new HttpError(400, "Choose a supported description reuse policy.");
    if (step.purpose === "general" && step.descriptionPolicy !== "always") throw new HttpError(400, "Description reuse policies apply only to image-description steps.");
    if (step.purpose === "image_description" && (step.inputMode !== "image" || step.outputFormat !== "text"))
      throw new HttpError(400, "Image-description steps require image input and text output.");
    if (step.temperature !== null && (typeof step.temperature !== "number" || !Number.isFinite(step.temperature) || step.temperature < 0 || step.temperature > 2))
      throw new HttpError(400, "Temperature must be null or between 0 and 2.");
    return { id: stepId, name: stepName, modelId: positive(step.modelId, "model ID"), systemPrompt, userPrompt,
      inputMode: step.inputMode, outputFormat: step.outputFormat, purpose: step.purpose,
      descriptionPolicy: step.descriptionPolicy as ChainStepDefinition["descriptionPolicy"], temperature: step.temperature as number | null };
  });
  return { name, description, steps, ...("expectedRevision" in input ? { expectedRevision: positive(input.expectedRevision, "chain revision", 2147483647) } : {}) };
}

function canonical(value: unknown): ChainDefinition {
  try {
    if (!object(value) || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(value.createdAt)) || !Number.isFinite(Date.parse(value.updatedAt))) throw new Error();
    return { id: id(value.id), revision: positive(value.revision, "chain revision", 2147483647), createdAt: value.createdAt, updatedAt: value.updatedAt,
      ...validateChainInput({ name: value.name, description: value.description, steps: value.steps }) };
  } catch { throw new HttpError(502, "The database returned an invalid chain definition. Refresh before trying again."); }
}

function databaseRow(value: unknown): ChainDefinition {
  if (!object(value) || !Array.isArray(value.nonchalant_chain_steps)) throw new HttpError(502, "The database returned an invalid chain definition.");
  const positions = new Set<number>();
  const rows = value.nonchalant_chain_steps.map((row) => {
    if (!object(row) || typeof row.position !== "number" || !Number.isInteger(row.position) || row.position < 0 || positions.has(row.position))
      throw new HttpError(502, "The database returned invalid chain step ordering.");
    positions.add(row.position); return row;
  }).sort((a, b) => Number(a.position) - Number(b.position));
  if (rows.some((row, index) => row.position !== index)) throw new HttpError(502, "The database returned invalid chain step ordering.");
  return canonical({ id: value.id, name: value.name, description: value.description, revision: value.revision,
    createdAt: value.created_at, updatedAt: value.updated_at,
    steps: rows.map((row) => ({ id: row.id, name: row.name, modelId: row.model_id, systemPrompt: row.system_prompt,
      userPrompt: row.user_prompt, inputMode: row.input_mode, outputFormat: row.output_format, purpose: row.purpose,
      descriptionPolicy: row.description_policy, temperature: row.temperature })) });
}

/** Chain definitions use the public project key and the verified caller's JWT. */
export class StandaloneChainRepository {
  readonly client: SupabaseRepository;
  constructor(options: ConstructorParameters<typeof SupabaseRepository>[0]) { this.client = new SupabaseRepository(options); }

  private async request(token: string, path: string, options: { method?: string; query?: Record<string, string | number>; body?: unknown; prefer?: string } = {}): Promise<unknown> {
    if (typeof token !== "string" || !token || token.length > 16384 || /\s/.test(token)) throw new HttpError(401, "Sign in before using Nonchalant.");
    const url = new URL(path, this.client.url);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
    let response: Response;
    try {
      response = await this.client.fetch(url, { method: options.method ?? "GET", redirect: "error", signal: AbortSignal.timeout(20000),
        headers: { apikey: this.client.publishableKey, Authorization: `Bearer ${token}`,
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}), ...(options.prefer ? { Prefer: options.prefer } : {}) },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
    } catch { throw new HttpError(503, "The chain database could not be reached. Try again."); }
    const text = await response.text();
    if (text.length > 8 * 1024 * 1024) throw new HttpError(502, "The chain database response exceeded the supported size.");
    let value: unknown = null;
    try { if (text) value = JSON.parse(text); } catch { if (response.ok) throw new HttpError(502, "The chain database returned an invalid response."); }
    if (!response.ok) {
      const code = object(value) ? value.code : undefined;
      if (response.status === 401) throw new HttpError(401, "Your session expired. Sign in again.");
      if (response.status === 403 || code === "42501") throw new HttpError(403, "Your account cannot manage this chain or image.");
      if (code === "P0001" && object(value) && value.message === "NONCHALANT_CHAIN_STALE") throw new HttpError(409, "This chain changed since you opened it. Refresh before saving again.");
      if (code === "P0002") throw new HttpError(404, "The chain is missing or inaccessible.");
      if (["23503", "23505", "23514", "22023", "22P02"].includes(String(code))) throw new HttpError(400, "Check the chain settings and selected models, then try again.");
      if (response.status === 404 || code === "PGRST205" || code === "42P01") throw new HttpError(503, "Standalone chain storage is not set up in this Supabase project.");
      throw new HttpError(502, "The database could not confirm this chain operation. Refresh before trying again.");
    }
    return value;
  }

  async list(token: string): Promise<ChainDefinition[]> {
    const result: ChainDefinition[] = [];
    for (let offset = 0; offset <= 1000; offset += 100) {
      const rows = await this.request(token, "/rest/v1/nonchalant_chains", { query: { select: CHAIN_FIELDS, order: "updated_at.desc,id.asc", limit: 100, offset } });
      if (!Array.isArray(rows)) throw new HttpError(502, "The database returned an invalid chain list.");
      if (result.length + rows.length > 1000) throw new HttpError(413, "This workspace has too many chains to load at once.");
      result.push(...rows.map(databaseRow));
      if (rows.length < 100) return result;
    }
    return result;
  }
  async get(token: string, chainId: string): Promise<ChainDefinition> {
    const rows = await this.request(token, "/rest/v1/nonchalant_chains", { query: { select: CHAIN_FIELDS, id: `eq.${id(chainId)}`, limit: 1 } });
    if (!Array.isArray(rows)) throw new HttpError(502, "The database returned an invalid chain response.");
    if (!rows.length) throw new HttpError(404, "The chain is missing or inaccessible.");
    if (rows.length !== 1) throw new HttpError(502, "The database returned an invalid chain response.");
    return databaseRow(rows[0]);
  }
  create(token: string, input: unknown): Promise<ChainDefinition> { return this.save(token, null, input); }
  update(token: string, chainId: string, input: unknown): Promise<ChainDefinition> { return this.save(token, id(chainId), input); }
  private async save(token: string, chainId: string | null, value: unknown): Promise<ChainDefinition> {
    const input = validateChainInput(value);
    if ((chainId === null && input.expectedRevision !== undefined) || (chainId !== null && input.expectedRevision === undefined))
      throw new HttpError(400, chainId === null ? "New chains do not have an existing revision." : "Supply the current chain revision before saving.");
    const models = new Map((await this.client.listModels(token)).map((model) => [model.id, model]));
    for (const step of input.steps) {
      const model = models.get(step.modelId);
      if (!model) throw new HttpError(400, "Choose an available model for every chain step.");
      if (step.temperature !== null && !model.is_temperature_supported)
        throw new HttpError(400, `The model for ${step.name} does not support temperature. Use its provider default.`);
    }
    const { expectedRevision, ...definition } = input;
    const saved = canonical(await this.request(token, "/rest/v1/rpc/nonchalant_save_chain", { method: "POST", body: {
      p_id: chainId, p_expected_revision: expectedRevision ?? null, p_definition: definition,
    } }));
    if ((chainId !== null && (saved.id !== chainId || saved.revision !== expectedRevision! + 1)) ||
      (chainId === null && saved.revision !== 1) || JSON.stringify({ name: saved.name, description: saved.description, steps: saved.steps }) !== JSON.stringify(definition))
      throw new HttpError(502, "The database did not confirm the saved chain. Refresh before trying again.");
    return saved;
  }
  async getImage(token: string, imageId: string): Promise<ChainImage> {
    const rows = await this.request(token, "/rest/v1/images", { query: { select: "id,url,image_description,additional_context", id: `eq.${id(imageId, "image ID")}`, limit: 1 } });
    if (!Array.isArray(rows)) throw new HttpError(502, "The database returned an invalid image response.");
    if (!rows.length) throw new HttpError(404, "This image is missing or inaccessible.");
    const row = rows[0];
    if (rows.length !== 1 || !object(row) || row.id !== imageId.toLowerCase() || ![row.url, row.image_description, row.additional_context].every((value) => value === null || typeof value === "string"))
      throw new HttpError(502, "The database returned an invalid image response.");
    return { id: row.id as string, url: row.url as string | null, description: row.image_description as string | null, additionalContext: row.additional_context as string | null };
  }
}
