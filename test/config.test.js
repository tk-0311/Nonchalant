import test from "node:test";
import assert from "node:assert/strict";
import { ConfigurationError, loadConfig, publicConfiguration } from "../src/config.js";

const publicEnv = {
  VERCEL: "1",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
};

test("public configuration explains missing server settings without initializing storage", () => {
  const info = publicConfiguration(publicEnv);
  assert.equal(info.configured, true);
  assert.equal(info.backendReady, false);
  assert.equal(info.mode, "vercel");
  assert.equal(info.storage, "supabase");
  assert.deepEqual(info.missingSettings.sort(), ["NONCHALANT_ENCRYPTION_KEY", "SUPABASE_SECRET_KEY"]);
  assert.ok(!JSON.stringify(info).includes("UPSTASH"));
  assert.throws(() => loadConfig(publicEnv), ConfigurationError);
});

test("Vercel uses private Supabase job storage without Redis and never publishes server secrets", () => {
  const env = {
    ...publicEnv,
    SUPABASE_SECRET_KEY: "sb_secret_private-storage-value",
    NONCHALANT_ENCRYPTION_KEY: "ab".repeat(32),
    CRON_SECRET: "private-cron-value",
  };
  const config = loadConfig(env);
  assert.equal(config.storageBackend, "supabase");
  assert.equal(config.storageKey, env.SUPABASE_SECRET_KEY);
  const info = publicConfiguration(env);
  assert.equal(info.backendReady, true);
  for (const secret of [env.SUPABASE_SECRET_KEY, env.NONCHALANT_ENCRYPTION_KEY, env.CRON_SECRET])
    assert.ok(!JSON.stringify(info).includes(secret));
});

test("a privileged key mistakenly placed in the public key setting is censored", () => {
  const secret = "sb_secret_do-not-publish-this";
  const env = { ...publicEnv, SUPABASE_PUBLISHABLE_KEY: secret };
  const info = publicConfiguration(env);
  assert.equal(info.supabasePublishableKey, "");
  assert.equal(info.configured, false);
  assert.ok(info.invalidSettings.includes("SUPABASE_PUBLISHABLE_KEY"));
  assert.ok(!JSON.stringify(info).includes(secret));
  assert.throws(() => loadConfig(env), /SUPABASE_PUBLISHABLE_KEY/);
});

test("local SQLite setup remains usable and Vercel never falls back to local data", () => {
  assert.equal(loadConfig({}).storageBackend, "sqlite");
  assert.equal(publicConfiguration({}).backendReady, false);
  assert.throws(() => loadConfig({ ...publicEnv, NONCHALANT_STORAGE: "sqlite" }), /NONCHALANT_STORAGE/);
});
