import path from "node:path";

export type StorageBackend = "sqlite" | "supabase" | "redis";
export interface NonchalantConfig {
  port: number;
  vercel: boolean;
  supabaseUrl: string;
  publishableKey: string;
  configured: boolean;
  encryptionKey: string;
  dataDir: string;
  storageBackend: StorageBackend;
  storageKey: string;
  allowedOrigins: string[];
  imageHosts: string[];
  compatibleHosts: string[];
  redisUrl: string;
  redisToken: string;
  cronSecret: string;
}

export class ConfigurationError extends Error {
  constructor(
    readonly missingSettings: string[],
    readonly invalidSettings: string[],
  ) {
    super([
      missingSettings.length ? "Missing server settings: " + missingSettings.join(", ") + "." : "",
      invalidSettings.length ? "Check server settings: " + invalidSettings.join(", ") + "." : "",
    ].filter(Boolean).join(" "));
    this.name = "ConfigurationError";
  }
}

function jwtRole(key: string): unknown {
  try {
    const value: unknown = JSON.parse(Buffer.from(key.split(".")[1] || "", "base64url").toString());
    return value && typeof value === "object" && "role" in value ? value.role : null;
  } catch { return null; }
}

function httpsOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

function inspectConfiguration(env: NodeJS.ProcessEnv) {
  const vercel = env.VERCEL === "1";
  const invalidSettings: string[] = [];
  const missingSettings: string[] = [];
  const rawUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supabaseUrl = httpsOrigin(rawUrl) || "";
  if (!rawUrl) missingSettings.push("SUPABASE_URL");
  else if (!supabaseUrl) invalidSettings.push("SUPABASE_URL");
  const rawPublicKey = env.SUPABASE_PUBLISHABLE_KEY || env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    env.SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const publicKeyValid = rawPublicKey.startsWith("sb_publishable_") || jwtRole(rawPublicKey) === "anon";
  const publishableKey = publicKeyValid ? rawPublicKey : "";
  if (!rawPublicKey) missingSettings.push("SUPABASE_PUBLISHABLE_KEY");
  else if (!publicKeyValid) invalidSettings.push("SUPABASE_PUBLISHABLE_KEY");

  const redisUrl = env.UPSTASH_REDIS_REST_URL || "";
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN || "";
  const selected = env.NONCHALANT_STORAGE || (vercel ? "supabase" : redisUrl && redisToken ? "redis" : "sqlite");
  const storageBackend: StorageBackend = selected === "supabase" || selected === "redis" ? selected : "sqlite";
  if (!["supabase", "redis", "sqlite"].includes(selected) || (vercel && storageBackend === "sqlite"))
    invalidSettings.push("NONCHALANT_STORAGE");
  const storageKey = env.NONCHALANT_SUPABASE_STORAGE_KEY || env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || "";
  const storageKeyName = env.NONCHALANT_SUPABASE_STORAGE_KEY ? "NONCHALANT_SUPABASE_STORAGE_KEY" :
    env.SUPABASE_SECRET_KEY ? "SUPABASE_SECRET_KEY" : env.SUPABASE_SERVICE_ROLE_KEY ? "SUPABASE_SERVICE_ROLE_KEY" : "SUPABASE_SECRET_KEY";
  if (storageBackend === "supabase") {
    if (!storageKey) missingSettings.push(storageKeyName);
    else if (/[\s\x00-\x1f\x7f]/.test(storageKey) ||
      (!(storageKey.startsWith("sb_secret_") && storageKey.length > 10) &&
        !(storageKey.split(".").length === 3 && jwtRole(storageKey) === "service_role")))
      invalidSettings.push(storageKeyName);
  }
  if (storageBackend === "redis") {
    if (!redisUrl) missingSettings.push("UPSTASH_REDIS_REST_URL");
    else if (!httpsOrigin(redisUrl)) invalidSettings.push("UPSTASH_REDIS_REST_URL");
    if (!redisToken) missingSettings.push("UPSTASH_REDIS_REST_TOKEN");
  }
  const encryptionKey = env.NONCHALANT_ENCRYPTION_KEY || "";
  if (!encryptionKey && vercel) missingSettings.push("NONCHALANT_ENCRYPTION_KEY");
  else if (encryptionKey && !/^[0-9a-f]{64}$/i.test(encryptionKey)) invalidSettings.push("NONCHALANT_ENCRYPTION_KEY");
  const list = (name: string) => (env[name] || "").split(",").map((value) => value.trim()).filter(Boolean);
  const config: NonchalantConfig = {
    port: Number(env.PORT || 4010),
    vercel,
    supabaseUrl,
    publishableKey,
    configured: Boolean(supabaseUrl && publishableKey),
    encryptionKey,
    // Mutable local state is never part of the deployment artifact.
    dataDir: path.resolve(/* turbopackIgnore: true */ env.NONCHALANT_DATA_DIR || ".data"),
    storageBackend,
    storageKey,
    allowedOrigins: list("ALLOWED_ORIGINS"),
    imageHosts: list("IMAGE_ALLOWED_HOSTS"),
    compatibleHosts: list("COMPATIBLE_API_HOSTS"),
    redisUrl,
    redisToken,
    cronSecret: env.CRON_SECRET || "",
  };
  return { config, missingSettings, invalidSettings };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  { validateRuntime = true }: { validateRuntime?: boolean } = {},
): NonchalantConfig {
  const { config, missingSettings, invalidSettings } = inspectConfiguration(env);
  if (validateRuntime) {
    // An unconfigured local SQLite instance must still serve its setup screen.
    const requiredMissing = config.vercel || config.storageBackend !== "sqlite" ? missingSettings : [];
    if (requiredMissing.length || invalidSettings.length)
      throw new ConfigurationError(requiredMissing, invalidSettings);
  }
  return config;
}

/** An explicit allowlist: server secrets must never be returned by /config. */
export function publicConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const { config, missingSettings, invalidSettings } = inspectConfiguration(env);
  return {
    supabaseUrl: config.supabaseUrl,
    supabasePublishableKey: config.publishableKey,
    configured: config.configured,
    mode: config.vercel ? "vercel" as const : "local" as const,
    backendReady: missingSettings.length === 0 && invalidSettings.length === 0,
    missingSettings,
    invalidSettings,
    storage: config.storageBackend,
  };
}
