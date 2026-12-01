import { mkdirSync, chmodSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { HttpError } from "./errors";
import { SupabaseStore } from "./supabase-store";
import type { DatabaseSync } from "node:sqlite";
import type { NonchalantConfig } from "./config";

export interface StoreOptions {
  nx?: boolean;
  ttlMs?: number | null;
}
export interface Storage {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, options?: StoreOptions): Promise<boolean>;
  compareDelete(key: string, value: unknown): Promise<void>;
  compareExpire(key: string, value: unknown, ttlMs: number): Promise<boolean>;
  indexJob(user: string, id: string, created: number): Promise<void>;
  listJobs(user: string, limit?: number): Promise<string[]>;
  enqueue(id: string, created: number): Promise<void>;
  dequeue(id: string): Promise<void>;
  pending(limit?: number): Promise<string[]>;
  rateLimit(key: string, limit: number, windowMs: number): Promise<boolean>;
  close(): void;
}
interface StoredRow {
  value: string;
  expires: number | null;
}
type RedisArgument = string | number;

export class SqliteStore implements Storage {
  readonly db: DatabaseSync;
  static async open(directory: string): Promise<SqliteStore> {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const { DatabaseSync } = await import("node:sqlite");
    const filename = path.join(directory, "nonchalant.sqlite");
    const instance = new SqliteStore(new DatabaseSync(filename));
    chmodSync(filename, 0o600);
    return instance;
  }
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records(key TEXT PRIMARY KEY,value TEXT NOT NULL,expires INTEGER);
      CREATE TABLE IF NOT EXISTS job_index(user_id TEXT NOT NULL,job_id TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(user_id,job_id));
      CREATE TABLE IF NOT EXISTS queue(job_id TEXT PRIMARY KEY,created INTEGER NOT NULL);`);
  }
  async get<T = unknown>(key: string): Promise<T | null> {
    const row = this.db
      .prepare("SELECT value,expires FROM records WHERE key=?")
      .get(key) as StoredRow | undefined;
    if (!row || (row.expires && row.expires <= Date.now())) return null;
    return JSON.parse(row.value) as T;
  }
  async set(
    key: string,
    value: unknown,
    { nx = false, ttlMs = null }: StoreOptions = {},
  ): Promise<boolean> {
    const expires = ttlMs ? Date.now() + ttlMs : null;
    const raw = JSON.stringify(value)!;
    if (nx) {
      const result = this.db
        .prepare(
          `INSERT INTO records(key,value,expires) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires WHERE records.expires IS NOT NULL AND records.expires<=?`,
        )
        .run(key, raw, expires, Date.now());
      return result.changes > 0;
    }
    this.db
      .prepare(
        "INSERT INTO records(key,value,expires) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires",
      )
      .run(key, raw, expires);
    return true;
  }
  async compareDelete(key: string, value: unknown): Promise<void> {
    this.db
      .prepare("DELETE FROM records WHERE key=? AND value=?")
      .run(key, JSON.stringify(value)!);
  }
  async compareExpire(
    key: string,
    value: unknown,
    ttlMs: number,
  ): Promise<boolean> {
    return (
      this.db
        .prepare(
          "UPDATE records SET expires=? WHERE key=? AND value=? AND expires>?",
        )
        .run(Date.now() + ttlMs, key, JSON.stringify(value)!, Date.now())
        .changes > 0
    );
  }
  async indexJob(user: string, id: string, created: number): Promise<void> {
    this.db
      .prepare("INSERT OR IGNORE INTO job_index VALUES(?,?,?)")
      .run(user, id, created);
  }
  async listJobs(user: string, limit = 50): Promise<string[]> {
    return (
      this.db
        .prepare(
          "SELECT job_id FROM job_index WHERE user_id=? ORDER BY created DESC LIMIT ?",
        )
        .all(user, limit) as { job_id: string }[]
    ).map((row) => row.job_id);
  }
  async enqueue(id: string, created: number): Promise<void> {
    this.db.prepare("INSERT OR IGNORE INTO queue VALUES(?,?)").run(id, created);
  }
  async dequeue(id: string): Promise<void> {
    this.db.prepare("DELETE FROM queue WHERE job_id=?").run(id);
  }
  async pending(limit = 10): Promise<string[]> {
    return (
      this.db
        .prepare("SELECT job_id FROM queue ORDER BY created LIMIT ?")
        .all(limit) as { job_id: string }[]
    ).map((row) => row.job_id);
  }
  async rateLimit(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<boolean> {
    // One synchronous SQLite transaction prevents concurrent counter resets.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT value,expires FROM records WHERE key=?")
        .get(key) as StoredRow | undefined;
      const active = row && row.expires !== null && row.expires > Date.now();
      const count = active ? (JSON.parse(row.value) as number) + 1 : 1;
      this.db
        .prepare(
          "INSERT INTO records(key,value,expires) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires=excluded.expires",
        )
        .run(
          key,
          JSON.stringify(count),
          active ? row.expires : Date.now() + windowMs,
        );
      this.db.exec("COMMIT");
      return count <= limit;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
}

export class RedisStore implements Storage {
  readonly url: string;
  readonly token: string;
  readonly prefix: string;
  readonly fetch: typeof fetch;
  constructor({
    url,
    token,
    namespace,
    fetchImpl = fetch,
  }: {
    url: string;
    token: string;
    namespace: string;
    fetchImpl?: typeof fetch;
  }) {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== "/"
    )
      throw new Error("Use the HTTPS Upstash Redis REST origin.");
    this.url = parsed.origin;
    this.token = token;
    this.prefix = `nonchalant:${namespace}:`;
    this.fetch = fetchImpl;
  }
  key(key: string): string {
    return this.prefix + key;
  }
  async command<T = unknown>(values: readonly RedisArgument[]): Promise<T> {
    const response = await this.fetch(this.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(values),
    });
    if (!response.ok)
      throw new HttpError(503, "Durable storage is unavailable.");
    const data = (await response.json()) as { error?: unknown; result: T };
    if (data.error)
      throw new HttpError(503, "Durable storage rejected the operation.");
    return data.result;
  }
  async get<T = unknown>(key: string): Promise<T | null> {
    const value = await this.command<string | null>(["GET", this.key(key)]);
    return value === null ? null : (JSON.parse(value) as T);
  }
  async set(
    key: string,
    value: unknown,
    { nx = false, ttlMs = null }: StoreOptions = {},
  ): Promise<boolean> {
    return (
      (await this.command([
        "SET",
        this.key(key),
        JSON.stringify(value)!,
        ...(nx ? ["NX"] : []),
        ...(ttlMs ? ["PX", ttlMs] : []),
      ])) === "OK"
    );
  }
  async compareDelete(key: string, value: unknown): Promise<void> {
    await this.command([
      "EVAL",
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
      1,
      this.key(key),
      JSON.stringify(value)!,
    ]);
  }
  async compareExpire(
    key: string,
    value: unknown,
    ttlMs: number,
  ): Promise<boolean> {
    return (
      (await this.command([
        "EVAL",
        "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('PEXPIRE',KEYS[1],ARGV[2]) else return 0 end",
        1,
        this.key(key),
        JSON.stringify(value)!,
        ttlMs,
      ])) === 1
    );
  }
  async indexJob(user: string, id: string, created: number): Promise<void> {
    await this.command(["ZADD", this.key(`index:${user}`), created, id]);
  }
  async listJobs(user: string, limit = 50): Promise<string[]> {
    return this.command<string[]>([
      "ZREVRANGE",
      this.key(`index:${user}`),
      0,
      limit - 1,
    ]);
  }
  async enqueue(id: string, created: number): Promise<void> {
    await this.command(["ZADD", this.key("queue"), "NX", created, id]);
  }
  async dequeue(id: string): Promise<void> {
    await this.command(["ZREM", this.key("queue"), id]);
  }
  async pending(limit = 10): Promise<string[]> {
    return this.command<string[]>(["ZRANGE", this.key("queue"), 0, limit - 1]);
  }
  async rateLimit(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<boolean> {
    const count = await this.command<number>([
      "EVAL",
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n",
      1,
      this.key(key),
      windowMs,
    ]);
    return count <= limit;
  }
  close(): void {}
}

export async function createStore(
  config: Pick<
    NonchalantConfig,
    "storageBackend" | "storageKey" | "redisUrl" | "redisToken" | "supabaseUrl" | "vercel" | "dataDir"
  >,
): Promise<Storage> {
  if (config.storageBackend === "supabase")
    return new SupabaseStore({
      url: config.supabaseUrl,
      secretKey: config.storageKey,
      namespace: new URL(config.supabaseUrl).hostname,
    });
  if (config.storageBackend === "redis" && config.redisUrl && config.redisToken)
    return new RedisStore({
      url: config.redisUrl,
      token: config.redisToken,
      namespace: new URL(config.supabaseUrl).hostname,
    });
  if (config.vercel)
    throw new Error(
      "Vercel requires durable Supabase or Redis storage; local SQLite cannot persist across function invocations.",
    );
  return SqliteStore.open(config.dataDir);
}

export type LockResult<T> = { acquired: false } | { acquired: true; value: T };
export async function withLock<T>(
  store: Storage,
  resource: string,
  callback: (ownsLease: () => Promise<boolean>) => Promise<T>,
  ttlMs = 360000,
): Promise<LockResult<T>> {
  const key = `lock:${resource}`;
  const owner = randomUUID();
  if (!(await store.set(key, owner, { nx: true, ttlMs })))
    return { acquired: false };
  let lost = false;
  const renew = async (): Promise<boolean> => {
    if (lost) return false;
    try {
      if (!(await store.compareExpire(key, owner, ttlMs))) lost = true;
    } catch {
      lost = true;
    }
    return !lost;
  };
  const timer = setInterval(
    () => {
      void renew();
    },
    Math.max(10, Math.floor(ttlMs / 3)),
  );
  timer.unref?.();
  try {
    return { acquired: true, value: await callback(renew) };
  } finally {
    clearInterval(timer);
    await store.compareDelete(key, owner);
  }
}
