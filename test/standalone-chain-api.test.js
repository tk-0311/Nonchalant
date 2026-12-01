import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createApp } from "../src/app.js";
import { createCipher } from "../src/crypto.js";
import { loadConfig } from "../src/config.js";
import { SqliteStore } from "../src/store.js";

const USER = "11111111-1111-4111-8111-111111111111", TOKEN = "verified.supabase.user-token";
const ID = "22222222-2222-4222-8222-222222222222", IMAGE = "33333333-3333-4333-8333-333333333333";
const model = { id: 1, name: "Model", provider_model_id: "model-v1", llm_provider_id: 1, is_temperature_supported: false };
const provider = { id: 1, name: "Provider", api_adapter: "openai", api_base_url: null };
const definition = () => ({ id: ID, name: "My chain", description: "", revision: 1,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), steps: [{
    id: randomUUID(), name: "Write", modelId: 1, systemPrompt: "Follow instructions", userPrompt: "{{input}} {{var:a}}",
    inputMode: "text", outputFormat: "text", purpose: "general", descriptionPolicy: "always", temperature: null,
  }] });

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nonchalant-chain-api-"));
  const store = await SqliteStore.open(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let admin = true, chain = definition(), key = true;
  const calls = { get: 0, save: 0, generate: [], status: 0 };
  const app = await createApp({ ...loadConfig({}), configured: true, supabaseUrl: "https://example.supabase.co",
    publishableKey: "sb_publishable_test", imageHosts: ["images.example.test"] }, {
    store, cipher: createCipher("ab".repeat(32)),
    repository: { verifyUser: async (token) => { assert.equal(token, TOKEN); return { id: USER }; },
      listModels: async () => [model], listProviders: async () => [provider] },
    vault: { isAdmin: async () => admin,
      status: async () => { calls.status++; return key ? { hasKey: true, adapter: "openai", baseUrl: null } : null; },
      resolve: async () => ({ adapter: "openai", apiKey: "private-provider-key", baseUrl: null }) },
    chainRepository: {
      list: async () => [structuredClone(chain)],
      get: async (token, id) => { assert.equal(token, TOKEN); assert.equal(id, ID); calls.get++; return structuredClone(chain); },
      create: async (_token, input) => { calls.save++; return { ...chain, ...input }; },
      update: async (_token, _id, input) => { calls.save++; return { ...chain, ...input, revision: 2 }; },
      getImage: async () => ({ id: IMAGE, url: "https://images.example.test/image.png", description: "A saved description", additionalContext: null }),
    },
    generate: async (input) => { calls.generate.push(input); return { text: "Result", usage: { inputTokens: 4, outputTokens: 2 } }; },
  });
  const request = (route, method = "GET", body, keyId) => new Request("http://localhost:4010" + route, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...(keyId ? { "Idempotency-Key": keyId } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { app, request, calls, setAdmin: (value) => { admin = value; }, setKey: (value) => { key = value; }, setChain: (value) => { chain = value; } };
}

test("standalone chain definitions are protected and chain CRUD is independent of humor flavors and studies", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.app.handle(new Request("http://localhost:4010/api/chains"))).status, 401);
  const list = await f.app.handle(f.request("/api/chains"));
  assert.equal(list.status, 200);
  assert.match(list.headers.get("Cache-Control"), /no-store/);
  assert.equal((await list.json()).chains[0].name, "My chain");
  assert.equal((await f.app.handle(f.request("/api/chains", "POST", definition()))).status, 201);
  assert.equal((await f.app.handle(f.request(`/api/chains/${ID}`, "PUT", { ...definition(), expectedRevision: 1 }))).status, 200);
  f.setAdmin(false);
  assert.equal((await f.app.handle(f.request(`/api/chains/${ID}/preview`, "POST", { input: "text", variables: {} }))).status, 403);
  assert.equal((await f.app.handle(f.request(`/api/chains/${ID}`, "PUT", {}))).status, 403);
  assert.equal(f.calls.save, 2);
});

test("chain previews make no provider call and reject missing variables before a run is accepted", async (t) => {
  const f = await fixture(t);
  const preview = await f.app.handle(f.request(`/api/chains/${ID}/preview`, "POST", { input: "Hello", variables: { a: "world" } }));
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).steps[0].userPrompt, "Hello world");
  assert.equal(f.calls.generate.length, 0);
  const invalid = await f.app.handle(f.request(`/api/chains/${ID}/runs`, "POST", { input: "Hello", variables: {} }, randomUUID()));
  assert.equal(invalid.status, 422);
  assert.equal(f.calls.generate.length, 0);
  assert.equal((await f.app.handle(f.request(`/api/chains/${ID}/runs`, "POST", { input: "Hello", variables: { a: "world" } }))).status, 400);
});

test("chain runs normalize variables, queue once and retain their accepted definition when the catalog changes", async (t) => {
  const f = await fixture(t), key = randomUUID(), scheduled = [];
  const first = await f.app.handle(f.request(`/api/chains/${ID}/runs`, "POST", { input: "Hello", variables: { z: "last", a: "world" } }, key), { schedule: (promise) => scheduled.push(promise) });
  assert.equal(first.status, 202);
  const { jobId } = await first.json();
  await Promise.all(scheduled);
  assert.equal(f.calls.generate.length, 1);
  const reads = f.calls.get;
  f.setChain({ ...definition(), revision: 2, name: "Edited after acceptance" });
  const second = await f.app.handle(f.request(`/api/chains/${ID}/runs`, "POST", { variables: { a: "world", z: "last" }, input: "Hello" }, key));
  assert.equal((await second.json()).jobId, jobId);
  assert.equal(f.calls.get, reads);
  assert.equal(f.calls.generate.length, 1);
  const detail = await (await f.app.handle(f.request(`/api/jobs/${jobId}`))).json();
  assert.equal(detail.kind, "chain");
  assert.equal(detail.chain.name, "My chain");
  assert.equal(detail.tasks[0].steps[0].userPrompt, "Hello world");
  assert.ok(!JSON.stringify(detail).includes("private-provider-key"));
});

test("saved-only description previews and runs work without a configured provider key", async (t) => {
  const f = await fixture(t), chain = definition();
  chain.steps[0] = { ...chain.steps[0], purpose: "image_description", inputMode: "image", descriptionPolicy: "saved_only" };
  f.setChain(chain); f.setKey(false);
  const input = { input: "", imageId: IMAGE, variables: {} };
  const preview = await (await f.app.handle(f.request(`/api/chains/${ID}/preview`, "POST", input))).json();
  assert.deepEqual(preview.issues, []);
  assert.equal(preview.steps[0].willReuseDescription, true);
  assert.equal(f.calls.status, 0);
  const scheduled = [];
  const response = await f.app.handle(f.request(`/api/chains/${ID}/runs`, "POST", input, randomUUID()), { schedule: (promise) => scheduled.push(promise) });
  assert.equal(response.status, 202);
  await Promise.all(scheduled);
  assert.equal(f.calls.generate.length, 0);
});
