import type { ChainStepTrace } from "../shared/chains";
export type { ChainDefinition, ChainInput, ChainRunInput, ChainStepDefinition, ChainPreview, ChainPreviewStep, ChainImage, ChainStepTrace } from "../shared/chains";

export type View = "connections" | "registry" | "chains" | "jobs";
export type Adapter =
  | "openai"
  | "anthropic"
  | "gemini"
  | "xai"
  | "openai_compatible";
export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "partially_completed"
  | "failed";

export interface PublicConfig {
  supabaseUrl: string;
  supabasePublishableKey: string;
  configured: boolean;
  mode: "local" | "vercel";
  backendReady?: boolean;
  missingSettings?: string[];
  invalidSettings?: string[];
  storage?: "supabase" | "redis" | "sqlite";
}

export function configurationSettingNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((name): name is string =>
    typeof name === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(name),
  ))].slice(0, 24);
}

export function configurationErrorText(value: unknown): string {
  if (value !== null && typeof value === "object") {
    const data = value as Record<string, unknown>;
    value = typeof data.error === "string" ? data.error : data.message;
  }
  return typeof value === "string"
    ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, 600)
    : "";
}

export function parsePublicConfig(
  value: unknown,
  fallbackMode: PublicConfig["mode"] = "local",
): PublicConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("The server returned an unexpected configuration response.");
  const data = value as Record<string, unknown>;
  if (
    typeof data.configured !== "boolean" ||
    typeof data.supabaseUrl !== "string" ||
    typeof data.supabasePublishableKey !== "string"
  ) throw new Error("The server returned an unexpected configuration response.");
  return {
    configured: data.configured,
    supabaseUrl: data.supabaseUrl,
    supabasePublishableKey: data.supabasePublishableKey,
    mode: data.mode === "local" || data.mode === "vercel" ? data.mode : fallbackMode,
    ...(typeof data.backendReady === "boolean" ? { backendReady: data.backendReady } : {}),
    ...(Array.isArray(data.missingSettings)
      ? { missingSettings: configurationSettingNames(data.missingSettings) }
      : {}),
    ...(Array.isArray(data.invalidSettings)
      ? { invalidSettings: configurationSettingNames(data.invalidSettings) }
      : {}),
    ...(data.storage === "supabase" || data.storage === "redis" || data.storage === "sqlite"
      ? { storage: data.storage }
      : {}),
  };
}

export interface Identity {
  user: { id: string; email?: string | null };
  admin: boolean;
  setupRequired: boolean;
}

export interface ProviderConnection {
  adapter: Adapter;
  baseUrl?: string | null;
  hasKey: boolean;
  last4?: string;
  updatedAt?: string;
  needsKeyUpdate?: boolean;
}

export interface Provider {
  id: number;
  name: string;
  api_adapter?: Adapter | null;
  api_base_url?: string | null;
  connection: ProviderConnection | null;
}

export interface Model {
  id: number;
  name: string;
  provider_model_id: string;
  llm_provider_id: number;
  is_temperature_supported: boolean;
}

export interface ProviderInput {
  name: string;
  api_adapter: Adapter;
  api_base_url: string | null;
}

export interface ModelInput {
  name: string;
  provider_model_id: string;
  llm_provider_id: number;
  is_temperature_supported: boolean;
}

export interface SavedProviderResponse {
  saved: true;
  provider: Omit<Provider, "connection">;
}

export interface SavedModelResponse {
  saved: true;
  model: Model;
}

export interface JobProgress {
  total: number;
  completed: number;
  failed: number;
  completedSteps: number;
  totalSteps: number;
}

export interface JobSummary {
  jobId: string;
  kind: "test" | "caption" | "chain";
  chain?: { id: string; name: string; revision: number };
  status: JobStatus;
  createdAt: string;
  progress: JobProgress;
  imageIds?: string[];
  captionIds?: string[];
}

export interface JobTask {
  imageId: string | null;
  status: JobStatus;
  completedSteps: number;
  totalSteps: number;
  captionIds: string[];
  error: string | null;
  output?: unknown;
  steps?: ChainStepTrace[];
}

export interface JobDetail extends JobSummary {
  tasks: JobTask[];
  output?: unknown;
  error?: string;
}

export interface CatalogResponse {
  providers: Provider[];
  models: Model[];
}

export interface KeyInput {
  apiKey: string;
}

export interface KeyResponse {
  saved: boolean;
  connection: ProviderConnection;
}

export interface PromptChainStep {
  id: number;
  order: number;
  modelId: number;
  systemPrompt: string;
  userPrompt: string;
  temperature: number | null;
  inputType: string;
  outputType: string;
  stepType: string;
  hidden: boolean;
  issues: string[];
}

export interface PromptChain {
  id: number;
  slug: string;
  captionCount: number;
  inMix: boolean;
  steps: PromptChainStep[];
  issues: string[];
}

export type CaptionGenerationInput = {
  studyId: number;
  humorFlavorSlug: string;
} & (
  | { imageId: string; studyImageSetId?: never }
  | { studyImageSetId: number; imageId?: never }
);

export const ADAPTERS: Record<Adapter, string> = {
  openai: "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Gemini Generate Content",
  xai: "xAI Chat Completions",
  openai_compatible: "OpenAI-compatible Chat Completions",
};

export function defaultAdapterForProvider(provider: Provider | undefined): Adapter | "" {
  if (provider?.api_adapter !== undefined) return provider.api_adapter ?? "";
  switch (provider?.name.toLowerCase().replace(/[^a-z0-9]/g, "")) {
    case "openai": return "openai";
    case "anthropic":
    case "claude": return "anthropic";
    case "google":
    case "gemini":
    case "googlegemini":
    case "googleai":
    case "googleaistudio":
    case "googledeepmind": return "gemini";
    case "xai":
    case "grok":
    case "xaigrok": return "xai";
    default: return "";
  }
}

export const TERMINAL = new Set<JobStatus>([
  "completed",
  "partially_completed",
  "failed",
]);

export function pretty(value: string): string {
  return value
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function safeMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "The request could not be completed. Please try again.";
}

export function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function outputText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.slice(0, 50000);
  try {
    return JSON.stringify(value, null, 2).slice(0, 50000);
  } catch {
    return "This output could not be displayed.";
  }
}
