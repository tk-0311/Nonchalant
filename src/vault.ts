import { isIP } from "node:net";
import { HttpError, positiveId } from "./errors.js";
import { validateCompatibleBaseUrl } from "./providers.js";
import type {
  ProviderAdapter,
  ProviderConnection,
  RegistryProvider,
} from "./contracts.js";
import type { NonchalantConfig } from "./config.js";
import type { Cipher } from "./crypto.js";
import type { CredentialStore } from "./credentials.js";

export interface ProviderConnectionInput {
  adapter?: unknown;
  apiKey?: unknown;
  baseUrl?: unknown;
}
export interface ProviderStatus {
  adapter: ProviderAdapter;
  baseUrl: string | null;
  hasKey: true;
  last4: string;
  updatedAt: string | null;
  source: "saved";
}
export interface SavedProviderRecord extends ProviderStatus {
  envelope: string;
}
export interface Vault {
  isAdmin(token: string, userId: string): Promise<boolean>;
  save(
    provider: RegistryProvider,
    input: ProviderConnectionInput,
    token: string,
  ): Promise<ProviderStatus>;
  resolve(provider: RegistryProvider, token: string): Promise<ProviderConnection>;
  status(provider: RegistryProvider, token: string): Promise<ProviderStatus | null>;
}
export interface ProviderVaultDependencies {
  credentials: CredentialStore;
  cipher: Cipher;
  config: NonchalantConfig;
}

const ADAPTERS = new Set<ProviderAdapter>([
  "openai",
  "anthropic",
  "gemini",
  "openai_compatible",
  "xai",
]);
export function isAdapter(value: unknown): value is ProviderAdapter {
  return typeof value === "string" && ADAPTERS.has(value as ProviderAdapter);
}
export function validateProviderConnection(
  input: ProviderConnectionInput,
  allowedHosts: readonly string[] = [],
): ProviderConnection & { baseUrl: string | null } {
  if (!isAdapter(input.adapter))
    throw new HttpError(400, "Choose a supported provider adapter.");
  const apiKey = String(input.apiKey || "").trim();
  if (apiKey.length < 8 || apiKey.length > 4096 || /[^\x21-\x7e]/.test(apiKey))
    throw new HttpError(400, "Enter a valid provider API key without spaces.");
  let baseUrl = null;
  if (input.adapter === "openai_compatible") {
    let url;
    try {
      url = new URL(input.baseUrl as string);
    } catch {
      throw new HttpError(400, "Enter a valid compatible API base URL.");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port ||
      isIP(url.hostname) ||
      url.hostname === "localhost" ||
      url.hostname.endsWith(".localhost") ||
      !allowedHosts.includes(url.hostname)
    ) {
      throw new HttpError(
        400,
        "Use an HTTPS compatible API host listed in COMPATIBLE_API_HOSTS on the server.",
      );
    }
    baseUrl = validateCompatibleBaseUrl(url.href, allowedHosts);
  } else if (input.baseUrl)
    throw new HttpError(
      400,
      "Built-in adapters use their official provider endpoint.",
    );
  return { adapter: input.adapter, apiKey, baseUrl };
}

export class ProviderVault implements Vault {
  readonly credentials: CredentialStore;
  readonly cipher: Cipher;
  readonly config: NonchalantConfig;
  constructor({ credentials, cipher, config }: ProviderVaultDependencies) {
    this.credentials = credentials;
    this.cipher = cipher;
    this.config = config;
  }
  isAdmin(token: string, userId: string): Promise<boolean> {
    return this.credentials.isAdmin(token, userId);
  }
  context(
    id: number | string,
    adapter: ProviderAdapter,
    baseUrl: string | null | undefined,
  ): string {
    return `provider:${this.config.supabaseUrl}:${id}:${adapter}:${baseUrl || ""}`;
  }
  async save(
    provider: RegistryProvider,
    input: ProviderConnectionInput,
    token: string,
  ): Promise<ProviderStatus> {
    const id = positiveId(provider.id);
    const values = validateProviderConnection(
      input,
      this.config.compatibleHosts,
    );
    const record: ProviderStatus = {
      adapter: values.adapter,
      baseUrl: values.baseUrl,
      hasKey: true,
      last4: values.apiKey.slice(-4),
      updatedAt: new Date().toISOString(),
      source: "saved",
    };
    await this.credentials.put(id, {
      ...record,
      envelope: this.cipher.seal(
        { apiKey: values.apiKey },
        this.context(id, values.adapter, values.baseUrl),
      ),
    }, token);
    return record;
  }
  async resolve(provider: RegistryProvider, token: string): Promise<ProviderConnection> {
    const record = await this.credentials.get(positiveId(provider.id), token);
    if (record) {
      const { apiKey } = this.cipher.open<{ apiKey: string }>(
        record.envelope,
        this.context(provider.id, record.adapter, record.baseUrl),
      );
      return { adapter: record.adapter, baseUrl: record.baseUrl, apiKey };
    }
    throw new HttpError(409, `Configure an API key for provider ${provider.name}.`);
  }
  async status(provider: RegistryProvider, token: string): Promise<ProviderStatus | null> {
    const record = await this.credentials.get(positiveId(provider.id), token);
    if (record) {
      const { envelope, ...safe } = record;
      return safe;
    }
    return null;
  }
}
