export type View = "connections" | "playground" | "jobs";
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
}

export interface Provider {
  id: number;
  name: string;
  connection: ProviderConnection | null;
}

export interface Model {
  id: number;
  name: string;
  provider_model_id: string;
  llm_provider_id: number;
  is_temperature_supported: boolean;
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
  kind: "test" | "caption";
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
  adapter: Adapter;
  apiKey: string;
  baseUrl?: string;
}

export interface KeyResponse {
  saved: boolean;
  connection: ProviderConnection;
}

export interface GenerationInput {
  modelId: number;
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
}

export const ADAPTERS: Record<Adapter, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  xai: "xAI / Grok",
  openai_compatible: "OpenAI-compatible",
};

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
