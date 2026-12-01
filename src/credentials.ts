import { HttpError, positiveId, UUID } from "./errors.js";
import { SupabaseRepository } from "./supabase.js";
import { isAdapter } from "./vault.js";
import type { SavedProviderRecord } from "./vault.js";

export interface CredentialStore {
  isAdmin(token: string, userId: string): Promise<boolean>;
  get(providerId: number, token: string): Promise<SavedProviderRecord | null>;
  put(providerId: number, record: SavedProviderRecord, token: string): Promise<void>;
}

/** Only encrypted provider envelopes cross the Supabase boundary. */
export class SupabaseCredentialStore implements CredentialStore {
  readonly client: SupabaseRepository;
  constructor(options: ConstructorParameters<typeof SupabaseRepository>[0]) {
    this.client = new SupabaseRepository(options);
  }

  async isAdmin(token: string, userId: string): Promise<boolean> {
    if (!UUID.test(userId)) throw new HttpError(401, "A verified account is required.");
    const rows = await this.client.request(token, "/rest/v1/profiles", {
      query: { select: "id", id: `eq.${userId}`, is_superadmin: "eq.true", limit: 1 },
    });
    if (!Array.isArray(rows)) throw new HttpError(502, "Invalid workspace access response.");
    return rows.length === 1 && rows[0]?.id === userId;
  }

  async get(providerId: number, token: string): Promise<SavedProviderRecord | null> {
    const rows = await this.client.request(token, "/rest/v1/nonchalant_provider_credentials", {
      query: {
        select: "adapter,base_url,envelope,last4,updated_at",
        provider_id: `eq.${positiveId(providerId)}`,
        limit: 1,
      },
    });
    if (!Array.isArray(rows)) throw new HttpError(502, "Invalid provider credential response.");
    if (!rows.length) return null;
    const row: unknown = rows[0];
    if (
      !row || typeof row !== "object" ||
      !("adapter" in row) || !isAdapter(row.adapter) ||
      !("base_url" in row) || !(row.base_url === null || typeof row.base_url === "string") ||
      !("envelope" in row) || typeof row.envelope !== "string" ||
      !("last4" in row) || typeof row.last4 !== "string" || row.last4.length !== 4 ||
      !("updated_at" in row) || typeof row.updated_at !== "string"
    ) throw new HttpError(502, "Invalid provider credential response.");
    return {
      adapter: row.adapter,
      baseUrl: row.base_url,
      envelope: row.envelope,
      last4: row.last4,
      updatedAt: row.updated_at,
      hasKey: true,
      source: "saved",
    };
  }

  async put(providerId: number, record: SavedProviderRecord, token: string): Promise<void> {
    const id = positiveId(providerId);
    const rows = await this.client.request(token, "/rest/v1/nonchalant_provider_credentials", {
      method: "POST",
      query: { on_conflict: "provider_id", select: "provider_id,envelope" },
      prefer: "resolution=merge-duplicates,return=representation",
      body: {
        provider_id: id,
        adapter: record.adapter,
        base_url: record.baseUrl,
        envelope: record.envelope,
        last4: record.last4,
      },
    });
    if (
      !Array.isArray(rows) || rows.length !== 1 ||
      rows[0]?.provider_id !== id || rows[0]?.envelope !== record.envelope
    ) throw new HttpError(502, "Supabase did not confirm the provider credential save.");
  }
}
