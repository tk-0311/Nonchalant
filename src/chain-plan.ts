import { HttpError, UUID } from "./errors";
import type { RegistryModel, ImageSource } from "./contracts";
import type { JobPlan } from "./jobs";
import type { ChainDefinition, ChainImage, ChainPreview, ChainRunInput } from "../shared/chains";

const VARIABLE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN = new Set(["constructor", "prototype", "__proto__"]);

export function validateChainRunInput(value: unknown): ChainRunInput {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HttpError(400, "Send a chain input object.");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !["input", "imageId", "variables"].includes(key)))
    throw new HttpError(400, "Use text, an image ID and named variables for this run.");
  const input = row.input ?? "";
  if (typeof input !== "string" || input.length > 60000 || input.includes("\u0000"))
    throw new HttpError(400, "Chain text input must contain at most 60,000 characters.");
  let imageId: string | undefined;
  if (row.imageId !== undefined) {
    if (typeof row.imageId !== "string" || !UUID.test(row.imageId.trim()))
      throw new HttpError(400, "Choose a valid saved image UUID.");
    imageId = row.imageId.trim().toLowerCase();
  }
  const variables = row.variables ?? {};
  if (!variables || typeof variables !== "object" || Array.isArray(variables))
    throw new HttpError(400, "Variables must be a JSON object containing string values.");
  const entries = Object.entries(variables).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > 32) throw new HttpError(400, "Use at most 32 named variables.");
  let size = input.length;
  for (const [key, entry] of entries) {
    if (!VARIABLE.test(key) || FORBIDDEN.has(key) || typeof entry !== "string" || entry.length > 12000 || entry.includes("\u0000"))
      throw new HttpError(400, "Use simple variable names and string values of up to 12,000 characters.");
    size += entry.length;
  }
  if (size > 100000) throw new HttpError(413, "The combined chain input is too large.");
  return { input, ...(imageId ? { imageId } : {}), variables: Object.fromEntries(entries) };
}

interface StandalonePromptContext {
  image?: ImageSource;
  outputs?: readonly string[];
  input?: string;
  variables?: Record<string, string>;
}

export function applyOutputFormat(prompt: string, format: "text" | "json"): string {
  return format === "json" ? `${prompt}\n\nReturn only valid JSON. Do not include markdown fences or commentary.` : prompt;
}

/** One substitution pass: user-provided values never become new template code. */
export function renderStandalonePrompt(template: string, context: StandalonePromptContext, preview = false): string {
  const { image = {}, outputs = [], input = "", variables = {} } = context;
  const rendered = template.replace(/\{\{([^{}]+)\}\}/g, (_match, raw: string) => {
    const key = raw.trim();
    if (key === "input") return input;
    if (key === "image_description") return image.image_description || "";
    if (key === "additional_context") return image.additional_context || "";
    if (key === "previous") return outputs.at(-1) || "";
    if (/^step:\d+$/.test(key)) {
      const index = Number(key.slice(5)) - 1;
      if (index < 0 || index >= outputs.length)
        throw new HttpError(400, "A prompt refers to an unavailable earlier step.");
      return outputs[index];
    }
    if (key.startsWith("var:")) {
      const name = key.slice(4);
      if (!VARIABLE.test(name) || FORBIDDEN.has(name) || !Object.hasOwn(variables, name))
        throw new HttpError(400, `Provide the named variable '${name.slice(0, 64)}' before running.`);
      return variables[name];
    }
    throw new HttpError(400, "This chain uses an unsupported template placeholder.");
  });
  if (rendered.length > 60000) throw new HttpError(413, "A rendered prompt exceeds 60,000 characters.");
  // The preview flag is intentionally explicit at the call site. Placeholder
  // values for future outputs are supplied by the planner, never invented here.
  void preview;
  return rendered;
}

export function prepareStandaloneChain(
  chain: ChainDefinition,
  input: ChainRunInput,
  models: RegistryModel[],
  savedImage: ChainImage | null,
): { plan: JobPlan; preview: ChainPreview } {
  const image: ImageSource = savedImage ? {
    id: savedImage.id, url: savedImage.url, image_description: savedImage.description,
    additional_context: savedImage.additionalContext,
  } : {};
  const previewImage = { ...image };
  const outputs: string[] = [];
  const issues: string[] = [];
  const previewSteps: ChainPreview["steps"] = [];
  if (chain.steps.length < 1 || chain.steps.length > 20)
    issues.push("A chain needs between 1 and 20 steps.");
  const steps = chain.steps.map((definition, index) => {
    const stepIssues: string[] = [];
    const model = models.find((item) => item.id === definition.modelId);
    if (!model) stepIssues.push("Choose an available registered model.");
    if (definition.temperature !== null && model && !model.is_temperature_supported)
      stepIssues.push(`${model.name} does not support a temperature setting.`);
    const description = previewImage.image_description?.trim() || "";
    const isDescription = definition.purpose === "image_description";
    const willReuseDescription = isDescription && definition.descriptionPolicy !== "always" && Boolean(description);
    if ((definition.inputMode === "image" || isDescription) && !savedImage)
      stepIssues.push("Select a saved image for this step.");
    if (isDescription && definition.descriptionPolicy === "saved_only" && !description)
      stepIssues.push("This step requires an existing image description.");
    if (definition.inputMode === "image" && !willReuseDescription && !savedImage?.url)
      stepIssues.push("The image has no usable image URL.");
    let systemPrompt = definition.systemPrompt, userPrompt = definition.userPrompt;
    if (!willReuseDescription) {
      if (!isDescription && /\{\{\s*image_description\s*\}\}/.test(systemPrompt + userPrompt) && !description)
        stepIssues.push("This prompt needs an image description. Add a description step or choose an image with a saved description.");
      try {
        const context = { image: previewImage, outputs, input: input.input, variables: input.variables };
        systemPrompt = renderStandalonePrompt(definition.systemPrompt, context, true);
        userPrompt = applyOutputFormat(renderStandalonePrompt(definition.userPrompt, context, true), definition.outputFormat);
      } catch (error) {
        stepIssues.push(error instanceof Error ? error.message : "This prompt could not be rendered.");
      }
    }
    const output = willReuseDescription ? description : `[Output of step ${index + 1}: ${definition.name}]`;
    if (isDescription) previewImage.image_description = output;
    outputs.push(output);
    previewSteps.push({ id: definition.id, name: definition.name, systemPrompt, userPrompt, willReuseDescription, issues: stepIssues });
    issues.push(...stepIssues.map((issue) => `${definition.name}: ${issue}`));
    return {
      id: index + 1, model: model ?? { id: definition.modelId, name: "Unavailable model", provider_model_id: "", llm_provider_id: 0, is_temperature_supported: false },
      systemPrompt: definition.systemPrompt, userPrompt: definition.userPrompt,
      temperature: definition.temperature, includeImage: definition.inputMode === "image",
      outputType: definition.outputFormat, chainStep: structuredClone(definition),
    };
  });
  return {
    plan: {
      kind: "chain", chain: { id: chain.id, name: chain.name, revision: chain.revision },
      imageIds: savedImage ? [savedImage.id] : [],
      tasks: [{ imageId: savedImage?.id ?? null, image, input: input.input, variables: input.variables, steps }],
    },
    preview: { chainId: chain.id, revision: chain.revision, image: savedImage, steps: previewSteps, issues: [...new Set(issues)] },
  };
}
