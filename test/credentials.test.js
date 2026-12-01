import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseCredentialStore } from "../src/credentials.js";
import { ProviderVault } from "../src/vault.js";
import { createCipher } from "../src/crypto.js";
import { loadConfig } from "../src/config.js";

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "verified.supabase.user-token";
const KEY = "private-provider-api-key-1234";
const provider = { id: 1, name: "OpenAI" };
const config = {
  ...loadConfig({}),
  supabaseUrl: "https://example.supabase.co",
  publishableKey: "sb_publishable_test",
};

test("provider keys persist as ciphertext in Supabase across backend instances and rotations", async () => {
  let saved;
  const requests = [];
  const fetchImpl = async (url, options) => {
    assert.equal(options.headers.apikey, config.publishableKey);
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(options.redirect, "error");
    requests.push({ url, options });
    if (url.pathname.endsWith("profiles")) {
      assert.equal(url.searchParams.get("id"), `eq.${USER}`);
      assert.equal(url.searchParams.get("is_superadmin"), "eq.true");
      return Response.json([{ id: USER }]);
    }
    assert.equal(url.pathname, "/rest/v1/nonchalant_provider_credentials");
    if (options.method === "POST") {
      assert.ok(!options.body.includes(KEY));
      assert.ok(!options.body.includes("replacement-provider-key"));
      assert.equal(options.headers.Prefer, "resolution=merge-duplicates,return=representation");
      assert.equal(url.searchParams.get("on_conflict"), "provider_id");
      saved = { ...JSON.parse(options.body), updated_at: new Date().toISOString() };
      assert.ok(!("apiKey" in saved));
      return Response.json([saved]);
    }
    assert.equal(url.searchParams.get("provider_id"), "eq.1");
    return Response.json(saved ? [saved] : []);
  };
  const makeVault = (project = config) => new ProviderVault({
    config: project,
    cipher: createCipher("ab".repeat(32)),
    credentials: new SupabaseCredentialStore({
      url: project.supabaseUrl,
      publishableKey: project.publishableKey,
      fetchImpl,
    }),
  });
  const first = makeVault();
  assert.equal(await first.isAdmin(TOKEN, USER), true);
  assert.equal(await first.status(provider, TOKEN), null);
  await first.save(provider, { adapter: "openai", apiKey: KEY }, TOKEN);
  const second = makeVault();
  assert.equal((await second.resolve(provider, TOKEN)).apiKey, KEY);
  const safe = await second.status(provider, TOKEN);
  assert.equal(safe.last4, "1234");
  assert.ok(!("envelope" in safe));
  assert.ok(!JSON.stringify(safe).includes(KEY));
  await second.save(provider, { adapter: "openai", apiKey: "replacement-provider-key" }, TOKEN);
  assert.equal((await first.resolve(provider, TOKEN)).apiKey, "replacement-provider-key");
  await assert.rejects(
    makeVault({ ...config, supabaseUrl: "https://other.supabase.co" }).resolve(provider, TOKEN),
    /could not be opened/,
  );
  assert.ok(requests.length > 4);
});

test("missing or revoked credentials and upstream failures never fall back to a local provider key", async () => {
  for (const status of [401, 403, 404, 500]) {
    const credentials = new SupabaseCredentialStore({
      url: config.supabaseUrl,
      publishableKey: config.publishableKey,
      fetchImpl: async () => Response.json({ message: KEY, details: TOKEN }, { status }),
    });
    await assert.rejects(credentials.get(1, TOKEN), (error) => {
      assert.ok(!error.message.includes(KEY));
      assert.ok(!error.message.includes(TOKEN));
      return true;
    });
  }
  const credentials = new SupabaseCredentialStore({
    url: config.supabaseUrl,
    publishableKey: config.publishableKey,
    fetchImpl: async () => Response.json([]),
  });
  assert.equal(await credentials.isAdmin(TOKEN, USER), false);
  const vault = new ProviderVault({ config, cipher: createCipher("ab".repeat(32)), credentials });
  await assert.rejects(vault.resolve(provider, TOKEN), /Configure an API key/);
  await assert.rejects(
    vault.save(provider, { adapter: "openai", apiKey: KEY }, TOKEN),
    /did not confirm/,
  );
});

test("only the verified user's superadmin profile grants workspace access", async () => {
  const credentials = new SupabaseCredentialStore({
    url: config.supabaseUrl,
    publishableKey: config.publishableKey,
    fetchImpl: async () => Response.json([{ id: "22222222-2222-4222-8222-222222222222" }]),
  });
  assert.equal(await credentials.isAdmin(TOKEN, USER), false);
  await assert.rejects(credentials.isAdmin(TOKEN, "invalid"), /verified account/);
});
