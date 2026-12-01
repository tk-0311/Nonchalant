/** Serializable standalone-chain contracts shared by the API and dashboard. */
export type ChainOutputFormat = "text" | "json";
export type DescriptionPolicy = "always" | "if_missing" | "saved_only";

export interface ChainStepDefinition {
  id: string;
  name: string;
  modelId: number;
  systemPrompt: string;
  userPrompt: string;
  inputMode: "text" | "image";
  outputFormat: ChainOutputFormat;
  purpose: "general" | "image_description";
  descriptionPolicy: DescriptionPolicy;
  temperature: number | null;
}

export interface ChainInput {
  name: string;
  description: string;
  steps: ChainStepDefinition[];
  expectedRevision?: number;
}

export interface ChainDefinition extends Omit<ChainInput, "expectedRevision"> {
  id: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChainRunInput {
  input: string;
  imageId?: string;
  variables: Record<string, string>;
}

export interface ChainImage {
  id: string;
  url: string | null;
  description: string | null;
  additionalContext: string | null;
}

export interface ChainPreviewStep {
  id: string;
  name: string;
  systemPrompt: string;
  userPrompt: string;
  willReuseDescription: boolean;
  issues: string[];
}

export interface ChainPreview {
  chainId: string;
  revision: number;
  image: ChainImage | null;
  steps: ChainPreviewStep[];
  issues: string[];
}

export interface ChainStepTrace {
  stepId: string;
  name: string;
  modelId: number;
  modelName: string;
  providerName: string;
  status: "pending" | "running" | "completed" | "skipped" | "failed";
  systemPrompt: string | null;
  userPrompt: string | null;
  output: string | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  usage: { inputTokens: number; outputTokens: number } | null;
}
