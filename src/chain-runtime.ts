import { HttpError } from "./errors";
import { renderStandalonePrompt, applyOutputFormat } from "./chain-plan";
import type { JobTask, JobStep, JobPhase, GenerationFunction, ImageLoader, JobConfig } from "./jobs";
import type { ProviderConnection } from "./contracts";
import type { ChainStepTrace } from "../shared/chains";

export interface DescriptionStore {
  saveImageDescription(token: string, imageId: string, description: string, options?: { expectedDescription?: string | null; imageUrl?: string | null }): Promise<void>;
}

export function newStepTrace(step: JobStep): ChainStepTrace {
  return {
    stepId: step.chainStep?.id ?? String(step.id), name: step.chainStep?.name ?? `Step ${step.id}`,
    modelId: step.model.id, modelName: step.model.name, providerName: step.provider.name,
    status: "pending", systemPrompt: null, userPrompt: null, output: null, error: null,
    startedAt: null, completedAt: null, durationMs: null, usage: null,
  };
}

export function reusesDescription(step: JobStep, description: string | null | undefined): boolean {
  return step.chainStep?.purpose === "image_description" &&
    step.chainStep.descriptionPolicy !== "always" && Boolean(description?.trim());
}

interface AdvanceChainOptions {
  task: JobTask;
  token: string;
  config: JobConfig;
  generate: GenerationFunction;
  imageLoader: ImageLoader;
  descriptionStore?: DescriptionStore;
  connectionFor: (step: JobStep) => Promise<ProviderConnection>;
  checkpoint: () => Promise<boolean>;
  phase: (phase: JobPhase) => void;
}

function traceFor(task: JobTask, index: number): ChainStepTrace {
  task.stepTraces ??= [];
  return task.stepTraces[index] ??= newStepTrace(task.steps[index]);
}

/** Advances one snapshotted step. Paid output is durable before validation/save. */
export async function advanceStandaloneTask(options: AdvanceChainOptions): Promise<boolean> {
  const { task, token, config, generate, imageLoader, descriptionStore, connectionFor, checkpoint, phase } = options;
  if (task.pendingDescriptionIndex !== undefined) {
    const index = task.pendingDescriptionIndex;
    const output = task.outputs[index];
    const trace = traceFor(task, index);
    phase("save");
    if (!descriptionStore || !task.imageId || typeof output !== "string" || !output.trim())
      throw new HttpError(409, "The generated description was retained, but its saved image cannot be updated.");
    if (!(await checkpoint())) return false;
    await descriptionStore.saveImageDescription(token, task.imageId, output,
      task.steps[index].chainStep?.descriptionPolicy === "if_missing"
        ? { expectedDescription: task.image.image_description ?? null, imageUrl: task.image.url ?? null }
        : { imageUrl: task.image.url ?? null });
    task.image.image_description = output;
    delete task.pendingDescriptionIndex;
    trace.status = "completed";
    trace.error = null;
    trace.completedAt = new Date().toISOString();
    if (task.outputs.length === task.steps.length) task.status = "completed";
    return checkpoint();
  }

  if (task.pendingValidationIndex !== undefined) {
    const index = task.pendingValidationIndex, output = task.outputs[index];
    const definition = task.steps[index]?.chainStep, trace = traceFor(task, index);
    phase("output");
    if (!definition) throw new HttpError(409, "This run is missing its saved chain step definition.");
    if (typeof output !== "string" || !output.trim() || output.length > 60000)
      throw new HttpError(422, "The step returned an empty or oversized response.");
    if (definition.outputFormat === "json") {
      try { JSON.parse(output.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")); }
      catch { throw new HttpError(422, "The step must return valid JSON. Its response was retained for inspection."); }
    }
    delete task.pendingValidationIndex;
    if (task.reusedStepIndices?.includes(index)) {
      trace.status = "skipped";
      trace.error = null;
      if (task.outputs.length === task.steps.length) task.status = "completed";
      phase("save");
      return checkpoint();
    }
    if (definition.purpose === "image_description") {
      task.outputs[index] = output.trim();
      trace.output = output.trim();
      task.pendingDescriptionIndex = index;
      phase("save");
      if (!(await checkpoint())) return false;
      return advanceStandaloneTask(options);
    }
    trace.status = "completed";
    if (task.outputs.length === task.steps.length) task.status = "completed";
    phase("save");
    return checkpoint();
  }

  const index = task.outputs.length;
  if (index >= task.steps.length) {
    task.status = "completed";
    return true;
  }
  const step = task.steps[index], definition = step.chainStep;
  if (!definition) throw new HttpError(409, "This run is missing its saved chain step definition.");
  const trace = traceFor(task, index);
  trace.error = null;
  if (reusesDescription(step, task.image.image_description)) {
    const description = task.image.image_description!.trim();
    const now = new Date().toISOString();
    Object.assign(trace, { status: "skipped", output: description, startedAt: now, completedAt: now, durationMs: 0, usage: null });
    task.outputs.push(description);
    task.reusedStepIndices = [...new Set([...(task.reusedStepIndices ?? []), index])];
    if (task.outputs.length === task.steps.length) task.status = "completed";
    phase("save");
    return checkpoint();
  }
  if (definition.purpose === "image_description" && definition.descriptionPolicy === "saved_only")
    throw new HttpError(400, "This step requires an existing saved image description.");

  const context = { image: task.image, outputs: task.outputs, input: task.input || "", variables: task.variables || {} };
  const systemPrompt = renderStandalonePrompt(step.systemPrompt, context);
  const userPrompt = applyOutputFormat(renderStandalonePrompt(step.userPrompt, context), definition.outputFormat);
  const connection = await connectionFor(step);
  const image = step.includeImage ? await imageLoader(task.image, config) : undefined;
  trace.status = "running";
  trace.systemPrompt = systemPrompt;
  trace.userPrompt = userPrompt;
  trace.startedAt = new Date().toISOString();
  trace.completedAt = null;
  const started = Date.now();
  task.inFlightStep = true;
  if (!(await checkpoint())) return false;
  const result = await generate({
    ...connection, model: step.model.provider_model_id, systemPrompt, prompt: userPrompt, image,
    ...(step.model.is_temperature_supported && step.temperature !== null && step.temperature !== undefined
      ? { temperature: step.temperature } : {}),
  }, { allowedCompatibleHosts: config.compatibleHosts });
  trace.durationMs = Date.now() - started;
  trace.completedAt = new Date().toISOString();
  const usage = result.usage;
  trace.usage = usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
    Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0
    ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : null;
  const output = typeof result.text === "string" ? result.text : "";
  trace.output = output;
  task.outputs.push(output);
  task.inFlightStep = false;
  task.pendingValidationIndex = index;
  phase("save");
  if (!(await checkpoint())) return false;
  return advanceStandaloneTask(options);
}
