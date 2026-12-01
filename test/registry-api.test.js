import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { createCipher } from "../src/crypto.js";
import { loadConfig } from "../src/config.js";

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "verified.supabase.access-token";
const provider = { id: 1, name: "OpenAI" };
const model = { id: 2, name: "Model", provider_model_id: "model-v1", llm_provider_id: 1, is_temperature_supported: false };

async function fixture({ admin = true, rateAllowed = true, compatibleHosts = [] } = {}) {
  const calls = [];
  const repository = {
    verifyUser: async (token) => { assert.equal(token, TOKEN); return { id: USER }; },
    listProviders: async () => [provider],
    listModels: async () => [model],
  };
  for (const [name, row] of [
    ["createProvider", provider], ["updateProvider", provider],
    ["createModel", model], ["updateModel", model],
  ]) repository[name] = async (...args) => { calls.push({ name, args }); return row; };
  const app = await createApp({
    ...loadConfig({}), configured: true, compatibleHosts,
    supabaseUrl: "https://example.supabase.co", publishableKey: "sb_publishable_test",
  }, {
    store: { rateLimit: async () => rateAllowed, close() {} },
    cipher: createCipher("ab".repeat(32)),
    repository,
    vault: { isAdmin: async () => admin },
  });
  return { app, calls, repository };
}

function request(path, method, body, headers = {}) {
  return new Request("http://localhost:4010" + path, {
    method,
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test("registry API creates and edits records using verified identity and exact record IDs", async () => {
  const { app, calls } = await fixture();
  for (const [path, method, input, expectedStatus, name, id] of [
    ["/api/providers", "POST", { name: "OpenAI" }, 201, "createProvider", null],
    ["/api/providers/1", "PATCH", { name: "Renamed" }, 200, "updateProvider", 1],
    ["/api/models", "POST", model, 400, null, null],
    ["/api/models", "POST", { name: "Model", provider_model_id: "model-v1", llm_provider_id: 1, is_temperature_supported: false }, 201, "createModel", null],
    ["/api/models/2", "PATCH", { name: "Model", provider_model_id: "model-v2", llm_provider_id: 1, is_temperature_supported: true }, 200, "updateModel", 2],
  ]) {
    const response = await app.handle(request(path, method, input));
    assert.equal(response.status, expectedStatus, method + " " + path);
    if (!name) continue;
    const saved = await response.json();
    assert.equal(saved.saved, true);
    const call = calls.at(-1);
    assert.equal(call.name, name);
    assert.deepEqual(call.args, id === null ? [TOKEN, USER, input] : [TOKEN, USER, id, input]);
  }
  const models = await app.handle(request("/api/models", "GET"));
  assert.deepEqual(await models.json(), { models: [model] });
});

test("registry writes require authentication and superadmin access before reaching persistence", async () => {
  const { app, calls } = await fixture({ admin: false });
  for (const [path, method] of [["/api/providers", "POST"], ["/api/providers/1", "PATCH"], ["/api/models", "POST"], ["/api/models/2", "PATCH"]]) {
    assert.equal((await app.handle(request(path, method, { name: "Provider" }))).status, 403);
    assert.equal((await app.handle(new Request("http://localhost:4010" + path, { method }))).status, 401);
  }
  assert.equal(calls.length, 0);
  assert.equal((await app.handle(request("/api/models", "GET"))).status, 403);
  assert.equal((await app.handle(new Request("http://localhost:4010/api/models"))).status, 401);
});

test("registry API rejects audit spoofing and invalid targets and respects rate limits", async () => {
  const { app, calls } = await fixture();
  for (const [path, method, input] of [
    ["/api/providers", "POST", { name: "Provider", created_by_user_id: USER }],
    ["/api/models", "POST", { ...model, modified_by_user_id: USER }],
    ["/api/providers/0", "PATCH", { name: "Provider" }],
    ["/api/models", "PATCH", { name: "Model" }],
  ]) assert.equal((await app.handle(request(path, method, input))).status, 400);
  assert.equal(calls.length, 0);
  const limited = await fixture({ rateAllowed: false });
  assert.equal((await limited.app.handle(request("/api/providers", "POST", { name: "Provider" }))).status, 429);
  assert.equal(limited.calls.length, 0);
});

test("PATCH preflight is allowed only for configured origins", async () => {
  const { app } = await fixture();
  const allowed = await app.handle(request("/api/models/2", "OPTIONS", null, { Origin: "http://localhost:4010", "Access-Control-Request-Method": "PATCH" }));
  assert.equal(allowed.status, 204);
  assert.ok(allowed.headers.get("Access-Control-Allow-Methods").includes("PATCH"));
  const denied = await app.handle(request("/api/models/2", "PATCH", model, { Origin: "https://untrusted.example" }));
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);
});

test("provider registry owns API settings and applies the server endpoint allowlist before persistence", async () => {
  const { app, calls } = await fixture({ compatibleHosts: ["api.groq.com"] });
  const input = { name: "Groq", api_adapter: "openai_compatible", api_base_url: "HTTPS://api.groq.com/openai/v1/" };
  assert.equal((await app.handle(request("/api/providers/1", "PATCH", input))).status, 200);
  assert.deepEqual(calls.at(-1).args, [TOKEN, USER, 1, { ...input, api_base_url: "https://api.groq.com/openai/v1" }]);
  const count = calls.length;
  for (const invalid of [
    { ...input, api_base_url: "https://evil.example/v1" },
    { ...input, api_base_url: "http://api.groq.com/openai/v1" },
    { name: "Groq", api_adapter: "openai_compatible" },
    { name: "Groq", api_base_url: "https://api.groq.com/openai/v1" },
    { ...input, api_adapter: "gemini" },
    { name: "Gemini", api_adapter: "gemini", api_base_url: false },
    { ...input, api_base_url: ["https://api.groq.com/openai/v1"] },
  ]) assert.equal((await app.handle(request("/api/providers/1", "PATCH", invalid))).status, 400);
  assert.equal(calls.length, count);
});
