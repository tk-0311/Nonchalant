import path from "node:path";

export interface NonchalantConfig {
  port: number;
  vercel: boolean;
  supabaseUrl: string;
  publishableKey: string;
  configured: boolean;
  encryptionKey: string;
  dataDir: string;
  allowedOrigins: string[];
  imageHosts: string[];
  compatibleHosts: string[];
  redisUrl: string;
  redisToken: string;
  cronSecret: string;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
): NonchalantConfig {
  const vercel = env.VERCEL === "1";
  const supabaseUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || "";
  const publishableKey =
    env.SUPABASE_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "";
  if (supabaseUrl) {
    const url = new URL(supabaseUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/"
    )
      throw new Error("SUPABASE_URL must be the HTTPS project origin.");
  }
  if (publishableKey && !publishableKey.startsWith("sb_publishable_")) {
    let role: unknown;
    try {
      const claims: unknown = JSON.parse(
        Buffer.from(publishableKey.split(".")[1] ?? "", "base64url").toString(),
      );
      if (typeof claims === "object" && claims !== null && "role" in claims)
        role = claims.role;
    } catch {
      /* Reject malformed or privileged keys. */
    }
    if (role !== "anon")
      throw new Error(
        "Use a Supabase publishable or legacy anon key, never a secret/service-role key.",
      );
  }
  const list = (name: string): string[] =>
    (env[name] || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  const encryptionKey = env.NONCHALANT_ENCRYPTION_KEY || "";
  if (encryptionKey && !/^[0-9a-f]{64}$/i.test(encryptionKey))
    throw new Error(
      "NONCHALANT_ENCRYPTION_KEY must contain exactly 64 hexadecimal characters.",
    );
  if (
    vercel &&
    (!encryptionKey ||
      !env.UPSTASH_REDIS_REST_URL ||
      !env.UPSTASH_REDIS_REST_TOKEN ||
      !supabaseUrl ||
      !publishableKey)
  ) {
    throw new Error(
      "Vercel requires Supabase settings, NONCHALANT_ENCRYPTION_KEY and durable Upstash Redis settings.",
    );
  }
  return {
    port: Number(env.PORT || 4010),
    vercel,
    supabaseUrl: supabaseUrl.replace(/\/$/, ""),
    publishableKey,
    configured: Boolean(supabaseUrl && publishableKey),
    encryptionKey,
    // Mutable local data is provisioned at runtime and must not be bundled.
    dataDir: path.resolve(/* turbopackIgnore: true */ env.NONCHALANT_DATA_DIR || ".data"),
    allowedOrigins: list("ALLOWED_ORIGINS"),
    imageHosts: list("IMAGE_ALLOWED_HOSTS"),
    compatibleHosts: list("COMPATIBLE_API_HOSTS"),
    redisUrl: env.UPSTASH_REDIS_REST_URL || "",
    redisToken: env.UPSTASH_REDIS_REST_TOKEN || "",
    cronSecret: env.CRON_SECRET || "",
  };
}
