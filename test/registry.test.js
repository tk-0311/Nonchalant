import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseRepository } from "../src/supabase.js";

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "verified-user-access-token";
const PUBLIC_KEY = "sb_publishable_registry_test";
const modelInput = {
  name: " Caption model ",
  provider_model_id: " exact-model-v1 ",
  llm_provider_id: 2,
  is_temperature_supported: true,
};
const provider = { id: 2, name: "OpenAI", api_adapter: "openai", api_base_url: null };
const model = {
  id: 4,
  name: "Caption model",
  provider_model_id: "exact-model-v1",
  llm_provider_id: 2,
  is_temperature_supported: true,
};

function fixture(respond = (call) => call.url.pathname.endsWith("llm_providers") ? [provider] : [model]) {
  const calls = [];
  const repo = new SupabaseRepository({
    url: "https://example.supabase.co",
    publishableKey: PUBLIC_KEY,
    fetchImpl: async (url, options) => {
      const call = { url: new URL(url), ...options, body: JSON.parse(options.body) };
      calls.push(call);
      const result = await respond(call);
      return result instanceof Response ? result : Response.json(result);
    },
  });
  return { calls, repo };
}

test("registry creates use the caller JWT and verified audit IDs, returning only catalog fields", async () => {
  const { repo, calls } = fixture((call) => [{
    ...(call.url.pathname.endsWith("llm_providers") ? provider : model),
    private_upstream_field: "must-not-return",
  }]);
  assert.deepEqual(await repo.createProvider(TOKEN, USER, { name: " OpenAI " }), provider);
  assert.deepEqual(await repo.createModel(TOKEN, USER, modelInput), model);
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.equal(call.headers.apikey, PUBLIC_KEY);
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers.Prefer, "return=representation");
    assert.equal(call.redirect, "error");
    assert.equal(call.body.created_by_user_id, USER);
    assert.equal(call.body.modified_by_user_id, USER);
    assert.equal(call.url.searchParams.get("id"), null);
    assert.ok(!("id" in call.body));
    assert.ok(!("apiKey" in call.body));
  }
  assert.equal(calls[0].url.pathname, "/rest/v1/llm_providers");
  assert.equal(calls[0].body.name, "OpenAI");
  assert.equal(calls[0].url.searchParams.get("select"), "id,name,api_adapter,api_base_url");
  assert.equal(calls[1].body.name, "Caption model");
  assert.equal(calls[1].body.provider_model_id, "exact-model-v1");
  assert.equal(calls[1].body.is_temperature_supported, true);
});

test("registry updates filter a single record and preserve creation audit fields", async () => {
  const { repo, calls } = fixture((call) => [{
    ...(call.url.pathname.endsWith("llm_providers")
      ? { ...provider, name: "Renamed provider" }
      : { ...model, is_temperature_supported: false }),
  }]);
  assert.equal((await repo.updateProvider(TOKEN, USER, 2, { name: " Renamed provider " })).name, "Renamed provider");
  assert.equal((await repo.updateModel(TOKEN, USER, 4, { ...modelInput, is_temperature_supported: false })).is_temperature_supported, false);
  assert.deepEqual(calls.map((call) => call.url.searchParams.get("id")), ["eq.2", "eq.4"]);
  for (const call of calls) {
    assert.equal(call.method, "PATCH");
    assert.equal(call.body.modified_by_user_id, USER);
    assert.ok(!("created_by_user_id" in call.body));
    assert.ok(!("created_datetime_utc" in call.body));
    assert.ok(!("modified_datetime_utc" in call.body));
    assert.ok(!("id" in call.body));
  }
  assert.ok(!("api_adapter" in calls[0].body));
  assert.ok(!("api_base_url" in calls[0].body));
});

test("provider API settings are validated, normalized and confirmed as registry metadata", async () => {
  const configured = { ...provider, name: "Groq", api_adapter: "openai_compatible", api_base_url: "https://api.groq.com/openai/v1" };
  const { repo, calls } = fixture(() => [{ ...configured, envelope: "must-not-return" }]);
  assert.deepEqual(await repo.updateProvider(TOKEN, USER, 2, {
    name: " Groq ", api_adapter: "openai_compatible", api_base_url: " HTTPS://api.groq.com/openai/v1/ ",
  }), configured);
  assert.equal(calls[0].body.api_adapter, "openai_compatible");
  assert.equal(calls[0].body.api_base_url, configured.api_base_url);
  const unset = fixture(() => [{ ...provider, api_adapter: null, api_base_url: null }]);
  assert.deepEqual(await unset.repo.updateProvider(TOKEN, USER, 2, {
    name: "OpenAI", api_adapter: null, api_base_url: null,
  }), { ...provider, api_adapter: null, api_base_url: null });
  const mismatch = fixture(() => [provider]);
  await assert.rejects(mismatch.repo.updateProvider(TOKEN, USER, 2, {
    name: "Groq", api_adapter: "openai_compatible", api_base_url: configured.api_base_url,
  }), (error) => error.status === 502 && /did not confirm/.test(error.message));
});

test("invalid registry fields, audit spoofing, IDs and unauthenticated requests never reach Supabase", async () => {
  const { repo, calls } = fixture();
  for (const input of [null, [], "OpenAI", {}, { name: "" }, { name: 7 }, { name: "x".repeat(161) }, { name: "Provider", apiKey: "private-key" }, { name: "Provider", created_by_user_id: USER }])
    await assert.rejects(repo.createProvider(TOKEN, USER, input), (error) => error.status === 400);
  for (const input of [
    { api_adapter: "openai" }, { api_base_url: null },
    { api_adapter: "unknown", api_base_url: null },
    { api_adapter: null, api_base_url: "https://api.groq.com/openai/v1" },
    { api_adapter: "openai", api_base_url: "https://api.groq.com/openai/v1" },
    { api_adapter: "openai_compatible", api_base_url: null },
    { api_adapter: "openai_compatible", api_base_url: "http://api.groq.com/openai/v1" },
    { api_adapter: "openai_compatible", api_base_url: "https://user:secret@api.groq.com/openai/v1" },
    { api_adapter: "openai_compatible", api_base_url: "x".repeat(501) },
  ]) await assert.rejects(repo.createProvider(TOKEN, USER, { name: "Provider", ...input }), (error) => error.status === 400);
  for (const input of [
    {}, { ...modelInput, name: " " }, { ...modelInput, provider_model_id: " " },
    { ...modelInput, provider_model_id: "x".repeat(301) },
    { ...modelInput, llm_provider_id: "1.or.id.gt.0" },
    { ...modelInput, llm_provider_id: 0 },
    { ...modelInput, llm_provider_id: Number.MAX_SAFE_INTEGER + 1 },
    { ...modelInput, is_temperature_supported: "true" },
    { ...modelInput, is_temperature_supported: undefined },
    { ...modelInput, modified_by_user_id: USER },
    { ...modelInput, api_adapter: "openai", api_base_url: null },
  ]) await assert.rejects(repo.createModel(TOKEN, USER, input), (error) => error.status === 400);
  for (const id of [-1, 0, 1.5, "1.or.id.gt.0", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(repo.updateProvider(TOKEN, USER, id, { name: "Provider" }), (error) => error.status === 400);
    await assert.rejects(repo.updateModel(TOKEN, USER, id, modelInput), (error) => error.status === 400);
  }
  await assert.rejects(repo.createProvider(TOKEN, "invalid", { name: "Provider" }), (error) => error.status === 400);
  await assert.rejects(repo.createModel("", USER, modelInput), (error) => error.status === 401);
  assert.equal(calls.length, 0);
});

test("registry errors are actionable without echoing Supabase details or credentials", async () => {
  const upstreamSecret = "private-upstream-detail-credential";
  for (const [status, code, expected, message] of [
    [409, "23505", 409, /already exists/],
    [403, "42501", 403, /permission/],
    [409, "23503", 400, /provider or your user profile/],
    [400, "23514", 400, /Check the registry fields/],
    [401, "PGRST301", 401, /session has expired/],
  ]) {
    const { repo, calls } = fixture(() => Response.json({ code, message: upstreamSecret, details: TOKEN }, { status }));
    await assert.rejects(repo.createProvider(TOKEN, USER, { name: "Provider" }), (error) => {
      assert.equal(error.status, expected);
      assert.match(error.message, message);
      assert.ok(!error.message.includes(upstreamSecret));
      assert.ok(!error.message.includes(TOKEN));
      return true;
    });
    assert.equal(calls.length, 1);
  }
  const { repo } = fixture(() => Response.json({ code: "23505", message: upstreamSecret }, { status: 409 }));
  await assert.rejects(repo.createModel(TOKEN, USER, modelInput), (error) => error.status === 409 && /model ID is already registered/.test(error.message));
});

test("empty and inconsistent save responses cannot be confirmed as successful mutations", async () => {
  const { repo } = fixture(() => []);
  await assert.rejects(repo.updateProvider(TOKEN, USER, 2, { name: "Provider" }), (error) => error.status === 404 && /Refresh/.test(error.message));
  await assert.rejects(repo.updateModel(TOKEN, USER, 4, modelInput), (error) => error.status === 404);
  await assert.rejects(repo.createProvider(TOKEN, USER, { name: "Provider" }), (error) => error.status === 502 && /Refresh/.test(error.message));
  for (const response of [null, {}, [provider, provider], [{ id: 3, name: "Wrong row" }]]) {
    const f = fixture(() => response);
    await assert.rejects(f.repo.updateProvider(TOKEN, USER, 2, { name: "Provider" }), (error) => error.status === 502);
  }
  const malformed = fixture(() => [{ ...model, is_temperature_supported: "true" }]);
  await assert.rejects(malformed.repo.updateModel(TOKEN, USER, 4, modelInput), (error) => error.status === 502);
  for (const row of [
    { id: 2, name: "Missing metadata" },
    { ...provider, api_adapter: "unknown" },
    { ...provider, api_base_url: "https://api.groq.com/openai/v1" },
  ]) {
    const malformedProvider = fixture(() => [row]);
    await assert.rejects(malformedProvider.repo.updateProvider(TOKEN, USER, 2, { name: "Provider" }), (error) => error.status === 502);
  }
});

test("registry-specific error mapping leaves existing caption request behavior unchanged", async () => {
  const { repo } = fixture(() => Response.json({ code: "23505", message: "private detail" }, { status: 409 }));
  await assert.rejects(repo.request(TOKEN, "/rest/v1/captions", { method: "POST", body: [] }), (error) => {
    assert.equal(error.status, 502);
    assert.ok(!error.message.includes("private detail"));
    assert.ok(!error.message.includes("already registered"));
    return true;
  });
});
