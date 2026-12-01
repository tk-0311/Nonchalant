/** Shared contracts for the provider boundary, Chucklesome catalog, and job plans. */
export type ProviderAdapter =
  | "openai"
  | "anthropic"
  | "gemini"
  | "openai_compatible"
  | "xai";

export interface ProviderConnection {
  adapter: ProviderAdapter;
  apiKey: string;
  baseUrl?: string | null;
}

export interface GenerationImage {
  base64: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
}

export interface GenerationInput {
  adapter: ProviderAdapter | "grok";
  apiKey: string;
  baseUrl?: string | null;
  model: string;
  systemPrompt?: string | null;
  prompt?: string | null;
  temperature?: number | null;
  image?: GenerationImage | null;
}

export interface GenerationOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowedCompatibleHosts?: readonly string[];
}

export interface GenerationResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  providerRequestId?: string;
}

export interface SupabaseUser {
  id: string;
  email: string | null;
}

export interface RegistryProvider {
  id: number;
  name: string;
  api_adapter?: ProviderAdapter | null;
  api_base_url?: string | null;
}

export interface RegistryModel {
  id: number;
  name: string;
  provider_model_id: string;
  llm_provider_id: number;
  is_temperature_supported: boolean;
}

export interface RegistryProviderInput {
  name: string;
  api_adapter?: ProviderAdapter | null;
  api_base_url?: string | null;
}

export interface RegistryModelInput {
  name: string;
  provider_model_id: string;
  llm_provider_id: number;
  is_temperature_supported: boolean;
}

export interface ImageSource {
  id?: string;
  url?: string | null;
  image_description?: string | null;
  additional_context?: string | null;
  celebrity_recognition?: string | null;
}

export interface CaptionFlavor {
  id: number;
  slug: string;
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

export interface PlannedStep {
  id: number;
  model: RegistryModel;
  systemPrompt: string;
  userPrompt: string;
  temperature: number | null;
  includeImage: boolean;
  outputType?: string;
  stepType?: string;
}

export interface CaptionPlanStep extends PlannedStep {
  outputType: string;
  stepType: string;
}

export interface CaptionPlanTask {
  id: string;
  studyId: number;
  imageId: string;
  flavor: CaptionFlavor;
  captionCount: number;
  image: ImageSource;
  steps: CaptionPlanStep[];
}

export interface CaptionPlan {
  kind: "caption";
  studyId: number;
  imageIds: string[];
  tasks: CaptionPlanTask[];
}

export interface CaptionPersistenceTask {
  id: string;
  studyId: number;
  imageId: string;
  flavor: { id: number };
}

export type CaptionRequest = {
  studyId: number;
  humorFlavorSlug?: string;
} & (
  | { imageId: string; studyImageSetId?: never }
  | { studyImageSetId: number; imageId?: never }
);

export interface CaptionRepository {
  verifyUser(token: string): Promise<SupabaseUser>;
  listProviders(token: string): Promise<RegistryProvider[]>;
  listModels(token: string): Promise<RegistryModel[]>;
  listPromptChains(token: string): Promise<PromptChain[]>;
  getModel(token: string, id: number | string): Promise<RegistryModel>;
  createProvider(token: string, userId: string, input: unknown): Promise<RegistryProvider>;
  updateProvider(token: string, userId: string, id: number, input: unknown): Promise<RegistryProvider>;
  createModel(token: string, userId: string, input: unknown): Promise<RegistryModel>;
  updateModel(token: string, userId: string, id: number, input: unknown): Promise<RegistryModel>;
  planCaptionJob(
    token: string,
    userId: string,
    request: unknown,
  ): Promise<CaptionPlan>;
  saveCaptionResults(
    token: string,
    userId: string,
    task: CaptionPersistenceTask,
    strings: readonly string[],
    options: { jobId: string },
  ): Promise<string[]>;
}
