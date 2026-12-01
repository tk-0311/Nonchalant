import { isIP } from "node:net";
import type {
  GenerationImage,
  GenerationOptions,
  GenerationResult,
  ProviderAdapter,
} from "./contracts.js";

export type {
  GenerationInput,
  GenerationOptions,
  GenerationResult,
  ProviderAdapter,
} from "./contracts.js";

interface ProviderErrorOptions {
  status?: number;
  providerStatus?: number;
  code?: string;
}
interface NormalizedGenerationInput {
  adapter: ProviderAdapter;
  apiKey: string;
  model: string;
  baseUrl?: unknown;
  prompt: string;
  systemPrompt: string;
  image: GenerationImage | undefined;
  temperature: number | undefined;
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}
function namedError(error: unknown, name: string): boolean {
  return record(error)?.name === name;
}
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value
        .map(record)
        .filter((item): item is Record<string, unknown> => item !== undefined)
    : [];
}
function firstRecord(value: unknown): Record<string, unknown> | undefined {
  return record(Array.isArray(value) ? value[0] : record(value)?.["0"]);
}
function imageMime(value: unknown): value is GenerationImage["mimeType"] {
  return (
    value === "image/png" || value === "image/jpeg" || value === "image/webp"
  );
}

const MAX_PROMPT_CHARS = 64_000;
const MAX_SYSTEM_CHARS = 32_000;
const MAX_OUTPUT_CHARS = 128_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 4096;
const ANTHROPIC_VERSION = "2026-10-21";

export const PROVIDER_ADAPTERS = Object.freeze([
  "openai",
  "anthropic",
  "gemini",
  "openai_compatible",
  "xai",
] as const);

/** Safe for client responses: original provider errors and credentials are never attached. */
export class ProviderError extends Error {
  status: number;
  code: string;
  providerStatus?: number;
  constructor(
    message: string,
    {
      status = 502,
      providerStatus,
      code = "provider_error",
    }: ProviderErrorOptions = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = code;
    if (providerStatus !== undefined) this.providerStatus = providerStatus;
  }
}

function invalid(message: string): ProviderError {
  return new ProviderError(message, {
    status: 400,
    code: "invalid_generation",
  });
}

/** Custom endpoints are configured by an operator, never accepted from a generation request. */
export function validateCompatibleBaseUrl(
  value: unknown,
  allowedHosts: readonly unknown[] = [],
): string {
  if (typeof value !== "string" || value.length > 500)
    throw invalid("Configure a valid OpenAI-compatible base URL.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("Configure a valid OpenAI-compatible base URL.");
  }
  const host = url.hostname.toLowerCase();
  const forbidden =
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443") ||
    host.endsWith(".") ||
    !host.includes(".") ||
    isIP(host) ||
    host.startsWith("[") ||
    host === "localhost" ||
    /\.(?:localhost|local|internal|test|invalid)$/.test(host) ||
    /%(?:2e|2f|5c)/i.test(url.pathname);
  if (forbidden)
    throw invalid(
      "Use an HTTPS provider hostname without credentials, query parameters, or a custom port.",
    );
  const hosts = Array.isArray(allowedHosts)
    ? allowedHosts.map((entry) => String(entry).toLowerCase())
    : [];
  if (!hosts.includes(host))
    throw invalid(
      "This compatible provider hostname is not in the server allowlist.",
    );
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function validateImage(value: unknown): GenerationImage | undefined {
  if (value === undefined || value === null) return undefined;
  const image = record(value);
  if (
    !image ||
    typeof image !== "object" ||
    typeof image.base64 !== "string" ||
    !imageMime(image.mimeType) ||
    image.base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      image.base64,
    )
  ) {
    throw invalid("Use a PNG, JPEG, or WebP source image under 3 MB.");
  }
  const bytes = Buffer.from(image.base64, "base64");
  if (
    !bytes.length ||
    bytes.length > MAX_IMAGE_BYTES ||
    bytes.toString("base64") !== image.base64
  ) {
    throw invalid("Use a valid source image under 3 MB.");
  }
  const mime = bytes
    .subarray(0, 8)
    .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? "image/png"
    : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      ? "image/jpeg"
      : bytes.length >= 12 &&
          bytes.toString("ascii", 0, 4) === "RIFF" &&
          bytes.toString("ascii", 8, 12) === "WEBP"
        ? "image/webp"
        : null;
  if (mime !== image.mimeType)
    throw invalid("The source image does not match its declared format.");
  return { base64: image.base64, mimeType: image.mimeType };
}

function validateInput(value: unknown): NormalizedGenerationInput {
  const input = record(value);
  if (!input) throw invalid("Supply a model and generation input.");
  const adapter = input.adapter === "grok" ? "xai" : input.adapter;
  if (
    typeof adapter !== "string" ||
    !(PROVIDER_ADAPTERS as readonly string[]).includes(adapter)
  )
    throw invalid("Choose a supported provider adapter.");
  const apiKey = input.apiKey;
  if (
    typeof apiKey !== "string" ||
    apiKey.length < 8 ||
    apiKey.length > 8192 ||
    /[^\x21-\x7e]/.test(apiKey)
  ) {
    throw invalid("Configure a valid provider API key.");
  }
  if (
    typeof input.model !== "string" ||
    !/^[A-Za-z0-9@][A-Za-z0-9._:/@-]{0,299}$/.test(input.model) ||
    input.model.includes("://")
  ) {
    throw invalid("Choose a valid provider model ID.");
  }
  const systemPrompt = input.systemPrompt ?? "";
  const prompt = input.prompt ?? "";
  if (
    typeof prompt !== "string" ||
    prompt.length > MAX_PROMPT_CHARS ||
    typeof systemPrompt !== "string" ||
    systemPrompt.length > MAX_SYSTEM_CHARS
  ) {
    throw invalid("The submitted prompts exceed the supported length.");
  }
  const image = validateImage(input.image);
  if (!prompt.trim() && !image)
    throw invalid("Enter a prompt or provide a source image.");
  let temperature: number | undefined;
  if (input.temperature !== undefined && input.temperature !== null) {
    if (
      typeof input.temperature !== "number" ||
      !Number.isFinite(input.temperature) ||
      input.temperature < 0 ||
      input.temperature > 2
    ) {
      throw invalid("Temperature must be a number between 0 and 2.");
    }
    if (adapter === "anthropic")
      throw invalid(
        "Temperature is not supported by the configured Anthropic API version.",
      );
    temperature = input.temperature;
  }
  if (adapter !== "openai_compatible" && input.baseUrl)
    throw invalid("Built-in providers use their fixed API endpoint.");
  return {
    ...input,
    adapter: adapter as ProviderAdapter,
    model: input.model,
    apiKey,
    prompt,
    systemPrompt,
    image,
    temperature,
  };
}

function requestFor(
  input: NormalizedGenerationInput,
  allowedHosts: readonly string[],
): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const { adapter, apiKey, model, systemPrompt, prompt, image, temperature } =
    input;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  let url: string;
  let body: Record<string, unknown>;
  if (adapter === "openai") {
    url = "https://api.openai.com/v1/responses";
    headers.Authorization = `Bearer ${apiKey}`;
    const content: Record<string, unknown>[] = prompt
      ? [{ type: "input_text", text: prompt }]
      : [];
    if (image)
      content.push({
        type: "input_image",
        image_url: `data:${image.mimeType};base64,${image.base64}`,
        detail: "auto",
      });
    body = {
      model,
      input: [{ role: "user", content }],
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false,
    };
    if (systemPrompt) body.instructions = systemPrompt;
    if (temperature !== undefined) body.temperature = temperature;
  } else if (adapter === "anthropic") {
    url = "https://api.anthropic.com/v1/messages";
    headers.Authorization = `Bearer ${apiKey}`;
    headers["anthropic-version"] = ANTHROPIC_VERSION;
    const content: Record<string, unknown>[] = [];
    if (image)
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: image.mimeType,
          data: image.base64,
        },
      });
    if (prompt) content.push({ type: "text", text: prompt });
    body = {
      model,
      messages: [{ role: "user", content }],
      max_tokens: MAX_OUTPUT_TOKENS,
      stream: false,
    };
    if (systemPrompt) body.system = systemPrompt;
  } else if (adapter === "gemini") {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.replace(/^models\//, ""))}:generateContent`;
    headers["x-goog-api-key"] = apiKey;
    const parts: Record<string, unknown>[] = prompt ? [{ text: prompt }] : [];
    if (image)
      parts.push({
        inlineData: { mimeType: image.mimeType, data: image.base64 },
      });
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    };
    body = {
      contents: [{ role: "user", parts }],
      generationConfig,
    };
    if (systemPrompt)
      body.systemInstruction = { parts: [{ text: systemPrompt }] };
    if (temperature !== undefined) generationConfig.temperature = temperature;
  } else {
    const base =
      adapter === "xai"
        ? "https://api.x.ai/v1"
        : validateCompatibleBaseUrl(input.baseUrl, allowedHosts);
    url = `${base}/chat/completions`;
    headers.Authorization = `Bearer ${apiKey}`;
    const content: Record<string, unknown>[] = prompt
      ? [{ type: "text", text: prompt }]
      : [];
    if (image)
      content.push({
        type: "image_url",
        image_url: { url: `data:${image.mimeType};base64,${image.base64}` },
      });
    const messages: Record<string, unknown>[] = systemPrompt
      ? [{ role: "system", content: systemPrompt }]
      : [];
    messages.push({ role: "user", content });
    body = { model, messages, max_tokens: MAX_OUTPUT_TOKENS, stream: false };
    if (temperature !== undefined) body.temperature = temperature;
  }
  return { url, headers, body };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError(
      "The provider response exceeded the supported size.",
    );
  }
  const reader = response.body?.getReader();
  if (!reader)
    throw new ProviderError("The provider returned an empty response.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new ProviderError(
          "The provider response exceeded the supported size.",
        );
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (namedError(error, "AbortError") || namedError(error, "TimeoutError"))
      throw error;
    throw new ProviderError("The provider returned an invalid response.");
  } finally {
    reader.releaseLock();
  }
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function outputFor(
  adapter: ProviderAdapter,
  result: Record<string, unknown>,
): GenerationResult {
  let text: unknown;
  let usage: GenerationResult["usage"];
  if (adapter === "openai") {
    if (result.status && result.status !== "completed")
      throw new ProviderError("The provider did not complete the response.");
    text = records(result.output)
      .filter((item) => item.type === "message")
      .flatMap((item) => records(item.content))
      .filter(
        (part) => part.type === "output_text" && typeof part.text === "string",
      )
      .map((part) => part.text)
      .join("\n");
    const tokens = record(result.usage);
    usage = {
      inputTokens: tokenCount(tokens?.input_tokens),
      outputTokens: tokenCount(tokens?.output_tokens),
    };
  } else if (adapter === "anthropic") {
    if (
      result.stop_reason &&
      !["end_turn", "stop_sequence"].includes(String(result.stop_reason))
    )
      throw new ProviderError("The provider did not complete a text response.");
    text = records(result.content)
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    const tokens = record(result.usage);
    usage = {
      inputTokens: tokenCount(tokens?.input_tokens),
      outputTokens: tokenCount(tokens?.output_tokens),
    };
  } else if (adapter === "gemini") {
    const candidate = firstRecord(result.candidates);
    if (candidate?.finishReason && candidate.finishReason !== "STOP")
      throw new ProviderError("The provider did not complete a text response.");
    const content = record(candidate?.content);
    text = records(content?.parts)
      .filter((part) => !part.thought && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
    const tokens = record(result.usageMetadata);
    usage = {
      inputTokens: tokenCount(tokens?.promptTokenCount),
      outputTokens: tokenCount(
        tokenCount(tokens?.candidatesTokenCount) +
          tokenCount(tokens?.thoughtsTokenCount),
      ),
    };
  } else {
    const choice = firstRecord(result.choices);
    if (choice?.finish_reason && choice.finish_reason !== "stop")
      throw new ProviderError("The provider did not complete a text response.");
    text = record(choice?.message)?.content;
    if (Array.isArray(text))
      text = records(text)
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n");
    const tokens = record(result.usage);
    usage = {
      inputTokens: tokenCount(tokens?.prompt_tokens),
      outputTokens: tokenCount(tokens?.completion_tokens),
    };
  }
  if (typeof text !== "string" || !text.trim())
    throw new ProviderError("The provider returned no usable text.");
  if (text.length > MAX_OUTPUT_CHARS)
    throw new ProviderError(
      "The provider output exceeded the supported length.",
    );
  return { text: text.trim(), usage };
}

/** Executes exactly one provider request. A failed call is never retried automatically. */
export async function generateText(
  input: unknown,
  {
    fetchImpl = fetch,
    timeoutMs = 90_000,
    allowedCompatibleHosts = [],
  }: GenerationOptions = {},
): Promise<GenerationResult> {
  const normalized = validateInput(input);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > 180_000
  )
    throw invalid("Use a provider timeout between 1 and 180 seconds.");
  const { url, headers, body } = requestFor(normalized, allowedCompatibleHosts);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
      redirect: "manual",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 300 && response.status < 400)
        throw new ProviderError("Provider redirects are not allowed.");
      throw new ProviderError(
        `The provider rejected the generation request (HTTP ${response.status}).`,
        {
          status: response.status === 429 ? 503 : 502,
          providerStatus: response.status,
        },
      );
    }
    const data = record(await boundedJson(response));
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new ProviderError("The provider returned an invalid response.");
    const result = outputFor(normalized.adapter, data);
    // A misconfigured compatible endpoint must not be able to echo its credential into the UI.
    result.text = result.text.split(normalized.apiKey).join("[redacted]");
    const requestId =
      response.headers.get("x-request-id") ||
      response.headers.get("request-id") ||
      data.responseId ||
      data.id;
    if (
      typeof requestId === "string" &&
      /^[A-Za-z0-9._:-]{1,200}$/.test(requestId) &&
      !requestId.includes(normalized.apiKey)
    )
      result.providerRequestId = requestId;
    return result;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (
      signal.aborted ||
      namedError(error, "AbortError") ||
      namedError(error, "TimeoutError")
    )
      throw new ProviderError("The provider request timed out.", {
        status: 504,
        code: "provider_timeout",
      });
    throw new ProviderError("The provider request could not be completed.");
  }
}
