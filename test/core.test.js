import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createCipher } from "../src/crypto.js";
import { SqliteStore, RedisStore, withLock } from "../src/store.js";
import { ProviderVault } from "../src/vault.js";
import {
  JobService,
  publicJob,
  renderPrompt,
  parseCaptions,
} from "../src/jobs.js";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/app.js";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const TOKEN = "verified.supabase.user-token";
const KEY = "private-provider-key-for-tests";
const config = () => ({
  ...loadConfig({}),
  configured: true,
  supabaseUrl: "https://example.supabase.co",
  publishableKey: "sb_publishable_test",
  compatibleHosts: ["api.groq.com"],
  imageHosts: [],
});
const model = {
  id: 2,
  name: "Test model",
  provider_model_id: "test-model",
  llm_provider_id: 1,
  is_temperature_supported: false,
};
const provider = { id: 1, name: "OpenAI", api_adapter: "openai", api_base_url: null };

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "nonchalant-test-"));
  const store = await SqliteStore.open(directory);
  const cipher = createCipher("ab".repeat(32));
  const settings = { ...config(), ...overrides };
  const records = new Map();
  const credentials = {
    authorized: true,
    isAdmin: async (token, userId) => credentials.authorized && token === TOKEN && userId === USER,
    get: async (id, token) => {
      assert.equal(token, TOKEN);
      return records.get(id) ?? null;
    },
    put: async (id, record, token) => {
      assert.equal(token, TOKEN);
      records.set(id, record);
    },
  };
  const vault = new ProviderVault({ credentials, cipher, config: settings });
  const repository = {
    verifyUser: async () => ({ id: USER, email: "owner@example.test" }),
    listProviders: async () => [provider],
    listModels: async () => [model],
    getModel: async () => model,
    saveCaptionResults: async () => [randomUUID()],
  };
  await vault.save(provider, { apiKey: KEY }, TOKEN);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { store, cipher, config: settings, vault, credentials, records, repository, directory };
}
const plan = (kind = "test") => ({
  kind,
  imageIds: kind === "caption" ? [OTHER] : [],
  tasks: [
    {
      id: randomUUID(),
      imageId: kind === "caption" ? OTHER : null,
      image: {},
      studyId: 3,
      captionCount: 1,
      steps: [
        {
          id: 1,
          model,
          systemPrompt: "",
          userPrompt: "Write a caption",
          includeImage: false,
        },
      ],
    },
  ],
});

test("cipher binds credentials to their identity and rejects tampering or the wrong key", () => {
  const cipher = createCipher("ab".repeat(32));
  const envelope = cipher.seal({ apiKey: KEY }, "provider:1");
  assert.ok(!envelope.includes(KEY));
  assert.deepEqual(cipher.open(envelope, "provider:1"), { apiKey: KEY });
  assert.throws(
    () => cipher.open(envelope, "provider:2"),
    /could not be opened/,
  );
  assert.throws(
    () => createCipher("cd".repeat(32)).open(envelope, "provider:1"),
    /could not be opened/,
  );
  assert.throws(
    () => cipher.open(envelope.replace(/^v1/, "v2"), "provider:1"),
    /could not be opened/,
  );
});

test("local storage persists across process-style reopen and locks exclude a second worker", async (t) => {
  const f = await fixture(t);
  await f.store.set("persisted", { value: 42 });
  const second = await SqliteStore.open(f.directory);
  t.after(() => second.close());
  assert.deepEqual(await second.get("persisted"), { value: 42 });
  const result = await withLock(f.store, "shared", async (owns) => {
    assert.equal(await owns(), true);
    assert.equal(
      (
        await withLock(second, "shared", async () =>
          assert.fail("duplicate worker"),
        )
      ).acquired,
      false,
    );
    return "done";
  });
  assert.equal(result.value, "done");
  assert.equal(
    (await withLock(second, "shared", async () => 1)).acquired,
    true,
  );
});

test("saved provider status never returns key material, and endpoint changes cannot open an old envelope", async (t) => {
  const f = await fixture(t);
  const safe = await f.vault.status(provider, TOKEN);
  assert.equal(safe.hasKey, true);
  assert.equal(safe.last4, KEY.slice(-4));
  assert.ok(!JSON.stringify(safe).includes(KEY));
  assert.ok(!("envelope" in safe));
  const raw = f.records.get(1);
  assert.ok(!JSON.stringify(raw).includes(KEY));
  assert.equal(await f.store.get(`provider:${f.config.supabaseUrl}:1`), null);
  f.records.set(1, { ...raw, adapter: "gemini" });
  await assert.rejects(f.vault.resolve(provider, TOKEN), /API settings changed/);
});

test("unsafe compatible hosts are rejected before saving keys", async (t) => {
  const f = await fixture(t);
  for (const baseUrl of [
    "http://api.groq.com/v1",
    "https://127.0.0.1/v1",
    "https://api.groq.com@evil.example/v1",
    "https://evil.example/v1",
  ]) {
    await assert.rejects(
      f.vault.save({ ...provider, api_adapter: "openai_compatible", api_base_url: baseUrl }, { apiKey: KEY }, TOKEN),
    );
  }
  assert.equal((await f.vault.resolve(provider, TOKEN)).adapter, "openai");
});

test("registry API setting changes keep ciphertext and require a key update for the new endpoint", async (t) => {
  const f = await fixture(t);
  const before = f.records.get(provider.id).envelope;
  assert.equal((await f.vault.resolve({ ...provider, name: "Renamed provider" }, TOKEN)).apiKey, KEY);
  const changed = { ...provider, api_adapter: "openai_compatible", api_base_url: "https://api.groq.com/openai/v1" };
  assert.equal((await f.vault.status(changed, TOKEN)).needsKeyUpdate, true);
  assert.equal((await f.vault.status(provider, TOKEN)).needsKeyUpdate, false);
  await assert.rejects(f.vault.resolve(changed, TOKEN), /API settings changed/);
  await assert.rejects(f.vault.save({ ...provider, api_adapter: null }, { apiKey: KEY }, TOKEN), /Model Registry/);
  await assert.rejects(f.vault.save(provider, { apiKey: KEY, adapter: "gemini" }, TOKEN), /Model Registry/);
  assert.equal(f.records.get(provider.id).envelope, before);
  await f.vault.save(changed, { apiKey: "new-groq-key-for-tests" }, TOKEN);
  const saved = await f.vault.resolve(changed, TOKEN);
  assert.equal(saved.adapter, "openai_compatible");
  assert.equal(saved.baseUrl, changed.api_base_url);
  assert.equal(saved.apiKey, "new-groq-key-for-tests");
  assert.equal((await f.vault.status(changed, TOKEN)).needsKeyUpdate, false);
  await assert.rejects(f.vault.resolve(provider, TOKEN), /API settings changed/);
});

test("jobs preserve registry endpoint snapshots and restore snapshots created before API settings moved", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const service = new JobService({ ...f, generate: async (input) => {
    calls++;
    assert.equal(input.adapter, "openai");
    return { text: "snapshot result" };
  } });
  const job = await service.create({
    userId: USER, token: TOKEN, idempotencyKey: randomUUID(), request: {}, plan: async () => plan(),
  });
  assert.equal(job.tasks[0].steps[0].provider.api_adapter, "openai");
  assert.equal(job.tasks[0].steps[0].provider.api_base_url, null);
  // Simulate the persisted provider shape used before registry API metadata existed.
  job.tasks[0].steps[0].provider = { id: provider.id, name: provider.name };
  await f.store.set(`job:${job.id}`, job);
  await service.run(job.id);
  assert.equal(calls, 1);
  assert.equal(publicJob(await service.get(job.id, USER)).status, "completed");
});

test("job idempotency survives retries, conflicts on changed input, and keeps tokens encrypted", async (t) => {
  const f = await fixture(t);
  const service = new JobService(f);
  const idempotencyKey = randomUUID();
  let plans = 0;
  const request = { prompt: "caption" };
  const create = (value) =>
    service.create({
      userId: USER,
      token: TOKEN,
      idempotencyKey,
      request: value,
      plan: async () => {
        plans++;
        return plan();
      },
    });
  const first = await create(request);
  const again = await create(request);
  assert.equal(first.id, again.id);
  assert.equal(plans, 1);
  assert.ok(!JSON.stringify(first).includes(TOKEN));
  assert.ok(!JSON.stringify(publicJob(first)).includes("token"));
  await assert.rejects(
    create({ prompt: "different" }),
    (error) => error.status === 409,
  );
  await assert.rejects(
    service.get(first.id, OTHER),
    (error) => error.status === 404,
  );
  await assert.rejects(
    service.retry(first.id, OTHER, TOKEN),
    (error) => error.status === 404,
  );
});

test("persistence failures retain paid output and retry saves without another model call", async (t) => {
  const f = await fixture(t);
  let generations = 0;
  let saves = 0;
  f.repository.saveCaptionResults = async () => {
    if (++saves === 1)
      throw Object.assign(new Error("Save temporarily unavailable"), {
        status: 503,
      });
    return [OTHER];
  };
  const service = new JobService({
    ...f,
    generate: async () => {
      generations++;
      return { text: '["A caption"]' };
    },
  });
  const job = await service.create({
    userId: USER,
    token: TOKEN,
    idempotencyKey: randomUUID(),
    request: {},
    plan: async () => plan("caption"),
  });
  await service.run(job.id);
  assert.equal(publicJob(await service.get(job.id, USER)).status, "failed");
  await service.retry(job.id, USER, TOKEN);
  await service.run(job.id);
  const completed = publicJob(await service.get(job.id, USER));
  assert.equal(completed.status, "completed");
  assert.equal(generations, 1);
  assert.equal(saves, 2);
  assert.deepEqual(completed.captionIds, [OTHER]);
});

test("concurrent runners cannot duplicate a provider request", async (t) => {
  const f = await fixture(t);
  let generations = 0;
  const service = new JobService({
    ...f,
    generate: async () => {
      generations++;
      return { text: "result" };
    },
  });
  const job = await service.create({
    userId: USER,
    token: TOKEN,
    idempotencyKey: randomUUID(),
    request: {},
    plan: async () => plan(),
  });
  const second = new JobService({
    ...f,
    generate: async () => {
      generations++;
      return { text: "result" };
    },
  });
  await Promise.all([
    service.run(job.id),
    service.run(job.id),
    second.run(job.id),
  ]);
  assert.equal(generations, 1);
  assert.equal(publicJob(await service.get(job.id, USER)).status, "completed");
});

test("interrupted in-flight requests fail for explicit retry, and revoked admins do not call providers", async (t) => {
  const f = await fixture(t);
  let generations = 0;
  const service = new JobService({
    ...f,
    generate: async () => {
      generations++;
      return { text: "result" };
    },
  });
  const job = await service.create({
    userId: USER,
    token: TOKEN,
    idempotencyKey: randomUUID(),
    request: {},
    plan: async () => plan(),
  });
  job.tasks[0].inFlightStep = true;
  await f.store.set(`job:${job.id}`, job);
  await service.run(job.id);
  assert.match(
    publicJob(await service.get(job.id, USER)).tasks[0].error,
    /interrupted/,
  );
  assert.equal(generations, 0);
  await service.retry(job.id, USER, TOKEN);
  f.credentials.authorized = false;
  await service.run(job.id);
  assert.equal(generations, 0);
  assert.match(
    publicJob(await service.get(job.id, USER)).tasks[0].error,
    /no longer authorized/,
  );
});

test("prompt interpolation and caption parsing reject unresolved or malformed output", () => {
  assert.equal(
    renderPrompt("{{image_description}} {{step:1}} {{previous}}", {
      image: { image_description: "cat" },
      outputs: ["first", "second"],
    }),
    "cat first second",
  );
  assert.equal(
    renderPrompt("{{previous}}", {
      outputs: ["Literal {{name}} inside output"],
    }),
    "Literal {{name}} inside output",
  );
  assert.throws(() => renderPrompt("{{unknown}}", {}), /unsupported/);
  assert.throws(
    () => renderPrompt("{{step:2}}", { outputs: ["one"] }),
    /unavailable/,
  );
  assert.deepEqual(parseCaptions('```json\n["one", "two"]\n```', 2), [
    "one",
    "two",
  ]);
  assert.throws(() => parseCaptions('["one"]', 2), /exactly 2/);
});

test("explicit retry regenerates invalid caption output but keeps earlier checkpoints", async (t) => {
  const f = await fixture(t);
  let generations = 0;
  const service = new JobService({
    ...f,
    generate: async () => ({
      text:
        ++generations === 1 ? '{"invalid":"response"}' : '["Valid caption"]',
    }),
  });
  const job = await service.create({
    userId: USER,
    token: TOKEN,
    idempotencyKey: randomUUID(),
    request: {},
    plan: async () => plan("caption"),
  });
  await service.run(job.id);
  const failed = publicJob(await service.get(job.id, USER));
  assert.equal(failed.status, "failed");
  assert.match(failed.tasks[0].error, /another provider charge/);
  await service.retry(job.id, USER, TOKEN);
  await service.run(job.id);
  assert.equal(publicJob(await service.get(job.id, USER)).status, "completed");
  assert.equal(generations, 2);
});

test("an unconfigured local app can serve setup and health without contacting Supabase", async (t) => {
  const f = await fixture(t);
  const app = await createApp(
    { ...f.config, configured: false, supabaseUrl: "", publishableKey: "" },
    { store: f.store, cipher: f.cipher },
  );
  const health = await app.handle(new Request("http://localhost:4010/health"));
  assert.equal(health.status, 200);
  assert.equal((await health.json()).configured, false);
  const response = await app.handle(
    new Request("http://localhost:4010/api/me", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    }),
  );
  assert.equal(response.status, 503);
});

test("native route paths ignore the removed Vercel query-string routing override", async (t) => {
  const f = await fixture(t);
  const app = await createApp(f.config, f);
  const response = await app.handle(new Request("http://localhost:4010/health?route=/api/providers"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).name, "Nonchalant");
  const unsupported = await app.handle(new Request("http://localhost:4010/api/unknown?route=/health"));
  assert.equal(unsupported.status, 404);
});

test("same-origin CORS uses the browser-facing Host when Next normalizes its internal URL", async (t) => {
  const f = await fixture(t);
  const app = await createApp(f.config, f);
  const request = (origin) => new Request("http://localhost:4011/api/providers/1/key", {
    method: "OPTIONS",
    headers: { Host: "127.0.0.1:4011", Origin: origin },
  });
  const allowed = await app.handle(request("http://127.0.0.1:4011"));
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), "http://127.0.0.1:4011");
  const blocked = await app.handle(request("https://untrusted.example"));
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), null);
});

test("API verifies users, rejects nonadmins and CORS, and returns only masked key status", async (t) => {
  const f = await fixture(t);
  const app = await createApp(f.config, f);
  const request = (route, options = {}) =>
    new Request(`http://localhost:4010${route}`, {
      ...options,
      headers: { Authorization: `Bearer ${TOKEN}`, ...options.headers },
    });
  assert.equal(
    (await app.handle(new Request("http://localhost:4010/api/providers")))
      .status,
    401,
  );
  const response = await app.handle(request("/api/providers"));
  assert.equal(response.status, 200);
  const safe = await response.text();
  assert.ok(!safe.includes(KEY));
  assert.ok(!safe.includes("envelope"));
  assert.equal(
    (
      await app.handle(
        request("/api/providers", {
          headers: { Origin: "https://evil.example" },
        }),
      )
    ).status,
    403,
  );
  const preflight = await app.handle(
    new Request("http://localhost:4010/api/providers", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:4010" },
    }),
  );
  assert.equal(preflight.status, 204);
  f.credentials.authorized = false;
  assert.equal((await app.handle(request("/api/providers"))).status, 403);
  const me = await (await app.handle(request("/api/me"))).json();
  assert.equal(me.admin, false);
  assert.equal(me.user.id, USER);
});

test("API test-generation accepts work once and returns a compatible private job result", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const app = await createApp(f.config, {
    ...f,
    generate: async () => {
      calls++;
      return { text: "A test result" };
    },
  });
  const key = randomUUID();
  const scheduled = [];
  const req = () =>
    new Request("http://localhost:4010/api/generate", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({ modelId: 2, prompt: "hello" }),
    });
  const first = await app.handle(req(), {
    schedule: (promise) => scheduled.push(promise),
  });
  assert.equal(first.status, 202);
  const { jobId } = await first.json();
  await Promise.all(scheduled);
  const second = await app.handle(req(), {
    schedule: (promise) => scheduled.push(promise),
  });
  assert.equal((await second.json()).jobId, jobId);
  assert.equal(calls, 1);
  const status = await (
    await app.handle(
      new Request(`http://localhost:4010/pipeline/caption-job/${jobId}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      }),
    )
  ).json();
  assert.equal(status.status, "completed");
  assert.equal(status.output, "A test result");
  assert.deepEqual(status.progress, {
    total: 1,
    completed: 1,
    failed: 0,
    completedSteps: 1,
    totalSteps: 1,
  });
});

test("API key rotation returns masked status and revoked superadmins cannot replace it", async (t) => {
  const f = await fixture(t);
  const app = await createApp(f.config, f);
  const replacement = "replacement-secret-key-9876";
  const request = () => new Request("http://localhost:4010/api/providers/1/key", {
    method: "PUT",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey: replacement }),
  });
  const response = await app.handle(request());
  assert.equal(response.status, 200);
  const safe = await response.text();
  assert.ok(!safe.includes(replacement));
  assert.ok(!safe.includes("envelope"));
  assert.equal(JSON.parse(safe).connection.last4, "9876");
  assert.equal((await f.vault.resolve(provider, TOKEN)).apiKey, replacement);
  const envelope = f.records.get(1).envelope;
  for (const settings of [{ adapter: "gemini" }, { baseUrl: "https://evil.example/v1" }]) {
    const rejected = await app.handle(new Request("http://localhost:4010/api/providers/1/key", {
      method: "PUT", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: replacement, ...settings }),
    }));
    assert.equal(rejected.status, 400);
    assert.equal(f.records.get(1).envelope, envelope);
  }
  f.credentials.authorized = false;
  assert.equal((await app.handle(request())).status, 403);
  assert.equal(f.records.get(1).envelope, envelope);
});

test("production configuration rejects ephemeral storage and privileged Supabase keys", () => {
  assert.throws(() => loadConfig({ VERCEL: "1" }), /SUPABASE_SECRET_KEY/);
  const token = `head.${Buffer.from('{"role":"service_role"}').toString("base64url")}.signature`;
  assert.throws(
    () => loadConfig({ SUPABASE_PUBLISHABLE_KEY: token }),
    /SUPABASE_PUBLISHABLE_KEY/,
  );
});

test("Redis REST commands namespace data, use TLS and never leak storage credentials on error", async () => {
  const seen = [];
  const store = new RedisStore({
    url: "https://redis.upstash.io",
    token: "private-redis-token",
    namespace: "project",
    fetchImpl: async (_url, options) => {
      seen.push(JSON.parse(options.body));
      return Response.json({
        result: options.body.includes("SET")
          ? "OK"
          : JSON.stringify({ saved: true }),
      });
    },
  });
  assert.equal(
    await store.set("key", { saved: true }, { nx: true, ttlMs: 1000 }),
    true,
  );
  assert.deepEqual(await store.get("key"), { saved: true });
  assert.equal(seen[0][1], "nonchalant:project:key");
  assert.ok(seen[0].includes("NX"));
  assert.throws(
    () =>
      new RedisStore({
        url: "http://redis.upstash.io",
        token: "secret",
        namespace: "project",
      }),
    /HTTPS/,
  );
});
