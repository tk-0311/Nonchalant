import { createHash, randomUUID } from "node:crypto";
import { HttpError, isStatusError } from "./errors";
import { withLock } from "./store";
import { isAdapter } from "./vault";
import { generateText } from "./providers";
import { loadImage } from "./images";
import type { NonchalantConfig } from "./config";
import type { Cipher } from "./crypto";
import type { Storage, LockResult } from "./store";
import type { Vault } from "./vault";
import type {
  RegistryProvider,
  RegistryModel,
  ImageSource,
  CaptionPersistenceTask,
  GenerationInput,
  GenerationOptions,
  GenerationImage,
} from "./contracts";

export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "partially_completed"
  | "failed";
export type TaskStatus = Exclude<JobStatus, "partially_completed">;
export type JobPhase = "provider" | "output" | "save";
export interface JobPlanStep {
  id: number;
  model: RegistryModel;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number | null;
  includeImage: boolean;
  outputType?: string;
  stepType?: string;
  provider?: RegistryProvider;
  connectionIdentity?: string;
}
export interface JobStep extends JobPlanStep {
  provider: RegistryProvider;
  connectionIdentity: string;
}
export interface JobPlanTask {
  id?: string;
  studyId?: number;
  imageId?: string | null;
  flavor?: { id: number; slug?: string };
  captionCount?: number;
  image: ImageSource;
  input?: string;
  steps: JobPlanStep[];
  outputs?: string[];
  status?: TaskStatus;
  captionIds?: string[];
  error?: string | null;
  inFlightStep?: boolean;
  failedPhase?: JobPhase | null;
}
export interface JobTask extends JobPlanTask {
  id: string;
  steps: JobStep[];
  outputs: string[];
  status: TaskStatus;
  captionIds: string[];
  error: string | null;
  inFlightStep: boolean;
}
export interface JobPlan {
  kind: "caption" | "test";
  studyId?: number;
  imageIds: string[];
  tasks: JobPlanTask[];
}
export interface JobRecord extends Omit<JobPlan, "tasks"> {
  id: string;
  userId: string;
  tasks: JobTask[];
  requestHash: string;
  createdAt: string;
  token: string;
}
export interface PublicJobTask {
  imageId: string;
  status: TaskStatus;
  completedSteps: number;
  totalSteps: number;
  captionIds: string[];
  error: string | null;
  output: string | null;
}
export interface PublicJob {
  jobId: string;
  kind: "caption" | "test";
  status: JobStatus;
  createdAt: string;
  imageIds: string[];
  captionIds: string[];
  progress: {
    total: number;
    completed: number;
    failed: number;
    completedSteps: number;
    totalSteps: number;
  };
  tasks?: PublicJobTask[];
  output?: string | null;
}
export interface JobRepository {
  verifyUser(token: string): Promise<{ id: string }>;
  listProviders(token: string): Promise<RegistryProvider[]>;
  saveCaptionResults(
    token: string,
    userId: string,
    task: CaptionPersistenceTask,
    strings: readonly string[],
    options: { jobId: string },
  ): Promise<string[]>;
}
export type JobConfig = Pick<
  NonchalantConfig,
  "supabaseUrl" | "compatibleHosts" | "imageHosts"
>;
export type GenerationFunction = (
  input: GenerationInput,
  options?: GenerationOptions,
) => Promise<{ text: string }>;
export type ImageLoader = (
  image: ImageSource,
  config: JobConfig,
) => Promise<GenerationImage>;
export interface JobServiceDependencies {
  store: Storage;
  cipher: Cipher;
  config: JobConfig;
  repository: JobRepository;
  vault: Pick<Vault, "resolve" | "isAdmin">;
  generate?: GenerationFunction;
  imageLoader?: ImageLoader;
}
export interface CreateJobInput {
  userId: string;
  token: string;
  idempotencyKey: string;
  request: unknown;
  plan: () => Promise<JobPlan>;
}
interface PromptContext {
  image?: ImageSource;
  outputs?: readonly string[];
  input?: string;
}

export const TERMINAL = new Set<JobStatus>([
  "completed",
  "partially_completed",
  "failed",
]);
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function jobIdFor(project: string, userId: string, key: string): string {
  const bytes = Buffer.from(
    digest(`${project}:${userId}:${key}`).slice(0, 32),
    "hex",
  );
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const text = bytes.toString("hex");
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}
export function renderPrompt(
  template: unknown,
  { image = {}, outputs = [], input = "" }: PromptContext,
): string {
  const source = String(template || "");
  for (const match of source.matchAll(/\{\{([^{}]+)\}\}/g)) {
    if (
      !/^(image_description|additional_context|previous|input|step:\d+)$/.test(
        match[1].trim(),
      )
    )
      throw new HttpError(
        400,
        "This prompt uses an unsupported template placeholder.",
      );
  }
  const text = source.replace(
    /\{\{\s*(image_description|additional_context|previous|input|step:\d+)\s*\}\}/g,
    (_: string, key: string) => {
      if (key === "image_description" || key === "additional_context")
        return image[key as "image_description" | "additional_context"] || "";
      if (key === "previous") return outputs.at(-1) || "";
      if (key === "input") return input;
      const index = Number(key.slice(5)) - 1;
      if (index < 0 || index >= outputs.length)
        throw new HttpError(
          400,
          "A prompt refers to an unavailable earlier step.",
        );
      return outputs[index];
    },
  );
  if (text.length > 60000)
    throw new HttpError(
      413,
      "The rendered prompt exceeds the generation size limit.",
    );
  return text;
}
export function parseCaptions(text: string, count: number): string[] {
  let value: unknown;
  const source = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    value = JSON.parse(source);
  } catch {
    value =
      count === 1
        ? [source]
        : source
            .split("\n")
            .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
            .filter(Boolean);
  }
  if (
    !Array.isArray(value) &&
    typeof value === "object" &&
    value !== null &&
    "captions" in value &&
    Array.isArray(value.captions)
  )
    value = value.captions;
  if (
    !Array.isArray(value) ||
    value.length !== count ||
    value.some(
      (item) => typeof item !== "string" || !item.trim() || item.length > 4000,
    )
  )
    throw new HttpError(
      422,
      `The final model response must contain exactly ${count} caption strings.`,
    );
  return (value as string[]).map((caption) => caption.trim());
}

export function publicJob(
  job: JobRecord,
  { detail = true }: { detail?: boolean } = {},
): PublicJob {
  const tasks = job.tasks;
  const completed = tasks.filter((task) => task.status === "completed").length;
  const failed = tasks.filter((task) => task.status === "failed").length;
  const status: JobStatus =
    completed + failed === tasks.length
      ? failed
        ? completed
          ? "partially_completed"
          : "failed"
        : "completed"
      : tasks.some((task) => task.status === "running" || task.outputs.length)
        ? "running"
        : "queued";
  const result: PublicJob = {
    jobId: job.id,
    kind: job.kind,
    status,
    createdAt: job.createdAt,
    imageIds: job.imageIds,
    captionIds: tasks.flatMap((task) => task.captionIds),
    progress: {
      total: tasks.length,
      completed,
      failed,
      completedSteps: tasks.reduce((sum, task) => sum + task.outputs.length, 0),
      totalSteps: tasks.reduce((sum, task) => sum + task.steps.length, 0),
    },
  };
  if (detail) {
    result.tasks = tasks.map((task) => ({
      imageId: task.imageId || task.id,
      status: task.status,
      completedSteps: task.outputs.length,
      totalSteps: task.steps.length,
      captionIds: task.captionIds,
      error: task.error,
      output: task.outputs.at(-1) || null,
    }));
    if (job.kind === "test") result.output = tasks[0]?.outputs.at(-1) || null;
  }
  return result;
}

export class JobService {
  readonly store: Storage;
  readonly cipher: Cipher;
  readonly config: JobConfig;
  readonly repository: JobRepository;
  readonly vault: Pick<Vault, "resolve" | "isAdmin">;
  readonly generate: GenerationFunction;
  readonly imageLoader: ImageLoader;
  readonly running: Map<string, Promise<void>>;
  constructor({
    store,
    cipher,
    config,
    repository,
    vault,
    generate = generateText,
    imageLoader = loadImage,
  }: JobServiceDependencies) {
    this.store = store;
    this.cipher = cipher;
    this.config = config;
    this.repository = repository;
    this.vault = vault;
    this.generate = generate;
    this.imageLoader = imageLoader;
    this.running = new Map();
  }
  async get(id: string, userId: string): Promise<JobRecord> {
    const job = await this.store.get<JobRecord>(`job:${id}`);
    if (!job || job.userId !== userId)
      throw new HttpError(404, "This job could not be found.");
    return job;
  }
  async list(userId: string): Promise<PublicJob[]> {
    const ids = await this.store.listJobs(userId);
    const jobs = await Promise.all(
      ids.map((id) => this.store.get<JobRecord>(`job:${id}`)),
    );
    return jobs
      .filter((job): job is JobRecord => job !== null && job.userId === userId)
      .map((job) => publicJob(job, { detail: false }));
  }
  async create({
    userId,
    token,
    idempotencyKey,
    request,
    plan,
  }: CreateJobInput): Promise<JobRecord> {
    const id = jobIdFor(this.config.supabaseUrl, userId, idempotencyKey);
    const requestHash = digest(JSON.stringify(request)!);
    const existing = await this.store.get<JobRecord>(`job:${id}`);
    if (existing) {
      if (existing.requestHash !== requestHash)
        throw new HttpError(
          409,
          "This idempotency key already belongs to a different request.",
        );
      await this.store.indexJob(userId, id, Date.parse(existing.createdAt));
      if (!TERMINAL.has(publicJob(existing).status))
        await this.store.enqueue(id, Date.parse(existing.createdAt));
      return existing;
    }
    const prepared = await plan();
    if (!prepared.tasks.length || prepared.tasks.length > 40)
      throw new HttpError(
        400,
        "A job must contain between 1 and 40 image/flavor tasks.",
      );
    const providers = await this.repository.listProviders(token);
    for (const task of prepared.tasks) {
      if (!task.steps.length || task.steps.length > 20)
        throw new HttpError(
          400,
          "A chain must contain between 1 and 20 supported steps.",
        );
      for (const step of task.steps) {
        const provider = providers.find(
          (row) => row.id === step.model.llm_provider_id,
        );
        if (!provider)
          throw new HttpError(
            400,
            "A model provider is missing or inaccessible.",
          );
        const connection = await this.vault.resolve(provider, token);
        step.provider = {
          id: provider.id, name: provider.name,
          api_adapter: connection.adapter, api_base_url: connection.baseUrl ?? null,
        };
        // The endpoint identity is frozen; rotating a key for the same endpoint is allowed.
        step.connectionIdentity = `${connection.adapter}:${connection.baseUrl || ""}`;
      }
      task.id ||= randomUUID();
      task.outputs = [];
      task.status = "queued";
      task.captionIds = [];
      task.error = null;
      task.inFlightStep = false;
    }
    const job: JobRecord = {
      id,
      userId,
      ...prepared,
      tasks: prepared.tasks as JobTask[],
      requestHash,
      createdAt: new Date().toISOString(),
      token: this.cipher.seal(token, `job-token:${id}:${userId}`),
    };
    if (!(await this.store.set(`job:${id}`, job, { nx: true }))) {
      const winner = (await this.store.get<JobRecord>(`job:${id}`))!;
      if (winner.requestHash !== requestHash)
        throw new HttpError(
          409,
          "This idempotency key already belongs to a different request.",
        );
      await this.store.indexJob(userId, id, Date.parse(winner.createdAt));
      if (!TERMINAL.has(publicJob(winner).status))
        await this.store.enqueue(id, Date.parse(winner.createdAt));
      return winner;
    }
    await this.store.indexJob(userId, id, Date.parse(job.createdAt));
    await this.store.enqueue(id, Date.parse(job.createdAt));
    return job;
  }
  async retry(id: string, userId: string, token: string): Promise<JobRecord> {
    const locked = await withLock(this.store, `job:${id}`, async () => {
      const job = await this.get(id, userId);
      if (!TERMINAL.has(publicJob(job).status))
        throw new HttpError(409, "This job is still running.");
      if (!job.tasks.some((task) => task.status === "failed"))
        throw new HttpError(409, "This job has no failed tasks to retry.");
      for (const task of job.tasks)
        if (task.status === "failed") {
          if (task.failedPhase === "output") task.outputs.pop();
          task.status = "queued";
          task.error = null;
          task.inFlightStep = false;
          task.failedPhase = null;
        }
      job.token = this.cipher.seal(token, `job-token:${id}:${userId}`);
      await this.store.set(`job:${id}`, job);
      await this.store.enqueue(id, Date.now());
      return job;
    });
    if (!locked.acquired)
      throw new HttpError(409, "This job is currently being processed.");
    return locked.value;
  }
  async advance(id: string): Promise<LockResult<boolean>> {
    return withLock(this.store, `job:${id}`, async (ownsLease) => {
      const job = await this.store.get<JobRecord>(`job:${id}`);
      if (!job) {
        await this.store.dequeue(id);
        return false;
      }
      const task = job.tasks.find(
        (entry) => !["completed", "failed"].includes(entry.status),
      );
      if (!task) {
        await this.store.dequeue(id);
        return false;
      }
      let phase: JobPhase = "provider";
      try {
        if (task.inFlightStep)
          throw new HttpError(
            409,
            "A previous provider request was interrupted. Retry explicitly; repeating it may incur another provider charge.",
          );
        const token = this.cipher.open<string>(
          job.token,
          `job-token:${id}:${job.userId}`,
        );
        const user = await this.repository.verifyUser(token);
        if (
          user.id !== job.userId ||
          !(await this.vault.isAdmin(token, user.id))
        )
          throw new HttpError(
            403,
            "The initiating account is no longer authorized. Sign in and retry.",
          );
        task.status = "running";
        task.error = null;
        if (task.outputs.length < task.steps.length) {
          const index = task.outputs.length;
          const step = task.steps[index];
          // Jobs created before registry API settings existed keep their original
          // endpoint in connectionIdentity. Restore that snapshot without guessing.
          let provider = step.provider;
          if (provider.api_adapter === undefined && provider.api_base_url === undefined) {
            const separator = step.connectionIdentity.indexOf(":");
            const adapter = step.connectionIdentity.slice(0, separator);
            if (separator < 0 || !isAdapter(adapter))
              throw new HttpError(409, "This job is missing its provider API settings. Start a new job.");
            provider = { ...provider, api_adapter: adapter, api_base_url: step.connectionIdentity.slice(separator + 1) || null };
          }
          const connection = await this.vault.resolve(provider, token);
          if (
            `${connection.adapter}:${connection.baseUrl || ""}` !==
            step.connectionIdentity
          )
            throw new HttpError(
              409,
              "The provider endpoint changed after this job was created. Start a new job.",
            );
          const context = {
            image: task.image,
            outputs: task.outputs,
            input: task.input || "",
          };
          let prompt =
            job.kind === "caption"
              ? renderPrompt(step.userPrompt, context)
              : step.userPrompt;
          if (job.kind === "caption" && index === task.steps.length - 1)
            prompt += `\n\nReturn only a JSON array containing exactly ${task.captionCount} caption strings. No markdown or commentary.`;
          const image = step.includeImage
            ? await this.imageLoader(task.image, this.config)
            : undefined;
          task.inFlightStep = true;
          await this.store.set(`job:${id}`, job);
          const result = await this.generate(
            {
              ...connection,
              model: step.model.provider_model_id,
              systemPrompt:
                job.kind === "caption"
                  ? renderPrompt(step.systemPrompt, context)
                  : step.systemPrompt,
              prompt,
              ...(step.model.is_temperature_supported &&
              step.temperature !== null &&
              step.temperature !== undefined
                ? { temperature: step.temperature }
                : {}),
              image,
            },
            { allowedCompatibleHosts: this.config.compatibleHosts },
          );
          if (!(await ownsLease())) return false;
          task.outputs.push(result.text);
          task.inFlightStep = false;
          await this.store.set(`job:${id}`, job);
        }
        if (task.outputs.length === task.steps.length) {
          if (job.kind === "caption") {
            phase = "output";
            const captions = parseCaptions(
              task.outputs.at(-1)!,
              task.captionCount!,
            );
            phase = "save";
            if (!(await ownsLease())) return false;
            task.captionIds = await this.repository.saveCaptionResults(
              token,
              job.userId,
              task as JobTask & CaptionPersistenceTask,
              captions,
              { jobId: id },
            );
          }
          task.status = "completed";
        }
      } catch (error) {
        if (!(await ownsLease())) return false;
        task.status = "failed";
        task.failedPhase = phase;
        task.error = isStatusError(error)
          ? error.message.slice(0, 300) +
            (phase === "output"
              ? " Retry generates the final response again and may incur another provider charge."
              : "")
          : "This step could not be completed. Check provider configuration and retry.";
        task.inFlightStep = false;
      }
      if (!(await ownsLease())) return false;
      await this.store.set(`job:${id}`, job);
      if (TERMINAL.has(publicJob(job).status)) await this.store.dequeue(id);
      return !TERMINAL.has(publicJob(job).status);
    });
  }
  run(id: string, budgetMs = 230000): Promise<void> {
    if (this.running.has(id)) return this.running.get(id)!;
    const promise = (async () => {
      const deadline = Date.now() + budgetMs;
      do {
        const result = await this.advance(id);
        if (!result.acquired || !result.value) return;
      } while (Date.now() < deadline - 100000);
    })()
      .catch(() => {
        /* Durable state remains queued for a later poll or recovery tick. */
      })
      .finally(() => this.running.delete(id));
    this.running.set(id, promise);
    return promise;
  }
  async recover(schedule: (promise: Promise<void>) => void): Promise<void> {
    for (const id of await this.store.pending(5)) schedule(this.run(id));
  }
}
