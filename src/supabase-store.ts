import { HttpError, UUID } from "./errors";
import type { Storage, StoreOptions } from "./store";

export interface SupabaseStoreOptions {
  url: string;
  secretKey: string;
  namespace: string;
  fetchImpl?: typeof fetch;
}

type Arguments = Record<string, unknown>;

function invalidConfiguration(): never {
  throw new Error(
    "Configure a Supabase project origin, server storage key and namespace for job storage.",
  );
}

function validLegacyKey(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part)))
    return false;
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    return typeof claims === "object" && claims !== null &&
      "role" in claims && claims.role === "service_role";
  } catch {
    return false;
  }
}

function key(value: string): string {
  if (typeof value !== "string" || !value.length || value.length > 1024)
    throw new Error("Use a valid job storage key.");
  return value;
}

function integer(value: number, zeroAllowed = false): number {
  if (!Number.isSafeInteger(value) || value < (zeroAllowed ? 0 : 1))
    throw new Error("Use a valid job storage count or duration.");
  return value;
}

function uuid(value: string): string {
  if (typeof value !== "string" || !UUID.test(value))
    throw new Error("Use a valid job storage UUID.");
  return value.toLowerCase();
}

function invalidResponse(): never {
  throw new HttpError(503, "Supabase job storage returned an invalid response.");
}

/** Backend-only access to Nonchalant's private state RPC, never user data APIs. */
export class SupabaseStore implements Storage {
  readonly url: URL;
  readonly namespace: string;
  readonly fetch: typeof fetch;
  #secretKey: string;
  #legacy: boolean;

  constructor({ url, secretKey, namespace, fetchImpl = fetch }: SupabaseStoreOptions) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      invalidConfiguration();
    }
    if (
      parsed.protocol !== "https:" || parsed.username || parsed.password ||
      parsed.pathname !== "/" || parsed.search || parsed.hash ||
      typeof namespace !== "string" || namespace.length > 253 ||
      !/^[a-z0-9][a-z0-9._:-]*$/i.test(namespace) ||
      typeof secretKey !== "string" || /[\s\x00-\x1f\x7f]/.test(secretKey)
    ) invalidConfiguration();
    const legacy = validLegacyKey(secretKey);
    if (!(secretKey.startsWith("sb_secret_") && secretKey.length > 10) && !legacy)
      invalidConfiguration();

    this.url = new URL("/rest/v1/rpc/nonchalant_state", parsed.origin);
    this.namespace = namespace;
    this.fetch = fetchImpl;
    this.#secretKey = secretKey;
    this.#legacy = legacy;
  }

  async #command(operation: string, arguments_: Arguments): Promise<unknown> {
    let body: string;
    try {
      body = JSON.stringify({
        operation,
        arguments: { namespace: this.namespace, ...arguments_ },
      });
    } catch {
      throw new HttpError(503, "The job state could not be stored.");
    }
    let response: Response;
    try {
      response = await this.fetch(this.url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          apikey: this.#secretKey,
          // Opaque secret API keys are not JWTs. Legacy service-role JWTs are.
          ...(this.#legacy ? { Authorization: `Bearer ${this.#secretKey}` } : {}),
          "Content-Type": "application/json",
        },
        body,
      });
    } catch {
      throw new HttpError(503, "Supabase job storage could not be reached. Please try again.");
    }
    if (!response.ok)
      throw new HttpError(
        503,
        "Supabase job storage is unavailable. Check its server key and database migration.",
      );
    try {
      return await response.json();
    } catch {
      return invalidResponse();
    }
  }

  async get<T = unknown>(storageKey: string): Promise<T | null> {
    return await this.#command("get", { key: key(storageKey) }) as T | null;
  }

  async set(
    storageKey: string,
    value: unknown,
    { nx = false, ttlMs = null }: StoreOptions = {},
  ): Promise<boolean> {
    const ttl = ttlMs === null || ttlMs === 0 ? null : integer(ttlMs);
    const result = await this.#command("set", {
      key: key(storageKey), value, nx, ttl_ms: ttl,
    });
    if (typeof result !== "boolean") return invalidResponse();
    return result;
  }

  async compareDelete(storageKey: string, value: unknown): Promise<void> {
    if (await this.#command("compare_delete", { key: key(storageKey), value }) !== null)
      invalidResponse();
  }

  async compareExpire(storageKey: string, value: unknown, ttlMs: number): Promise<boolean> {
    const result = await this.#command("compare_expire", {
      key: key(storageKey), value, ttl_ms: integer(ttlMs),
    });
    if (typeof result !== "boolean") return invalidResponse();
    return result;
  }

  async indexJob(user: string, id: string, created: number): Promise<void> {
    if (await this.#command("index_job", {
      user_id: uuid(user), job_id: uuid(id), created_ms: integer(created, true),
    }) !== null) invalidResponse();
  }

  async listJobs(user: string, limit = 50): Promise<string[]> {
    return this.#ids(await this.#command("list_jobs", {
      user_id: uuid(user), limit: integer(limit),
    }));
  }

  async enqueue(id: string, created: number): Promise<void> {
    if (await this.#command("enqueue", {
      job_id: uuid(id), created_ms: integer(created, true),
    }) !== null) invalidResponse();
  }

  async dequeue(id: string): Promise<void> {
    if (await this.#command("dequeue", { job_id: uuid(id) }) !== null)
      invalidResponse();
  }

  async pending(limit = 10): Promise<string[]> {
    return this.#ids(await this.#command("pending", { limit: integer(limit) }));
  }

  async rateLimit(storageKey: string, limit: number, windowMs: number): Promise<boolean> {
    const result = await this.#command("rate_limit", {
      key: key(storageKey), limit: integer(limit), window_ms: integer(windowMs),
    });
    if (typeof result !== "boolean") return invalidResponse();
    return result;
  }

  #ids(value: unknown): string[] {
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !UUID.test(id)))
      return invalidResponse();
    return value;
  }

  close(): void {}
}
