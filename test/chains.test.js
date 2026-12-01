import test from "node:test";
import assert from "node:assert/strict";
import { StandaloneChainRepository, validateChainInput } from "../src/chains.js";

const TOKEN = "verified.supabase.chain-token";
const CHAIN = "11111111-1111-4111-8111-111111111111";
const STEP = "22222222-2222-4222-8222-222222222222";
const SECOND = "33333333-3333-4333-8333-333333333333";
const IMAGE = "44444444-4444-4444-8444-444444444444";
const model = { id: 1, name: "Model", provider_model_id: "model-v1", llm_provider_id: 2, is_temperature_supported: true };
const step = { id: STEP, name: "Analyze", modelId: 1, systemPrompt: "Be helpful", userPrompt: "{{input}} {{var:tone}}",
  inputMode: "text", outputFormat: "text", purpose: "general", descriptionPolicy: "always", temperature: null };
const input = { name: "Chain", description: "Description", steps: [step] };
const canonical = (revision = 1) => ({ id: CHAIN, ...input, revision, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T11:00:00Z" });
const database = () => ({ id: CHAIN, name: input.name, description: input.description, revision: 1,
  created_at: canonical().createdAt, updated_at: canonical().updatedAt,
  nonchalant_chain_steps: [{ id: STEP, name: step.name, position: 0, model_id: 1, system_prompt: step.systemPrompt, user_prompt: step.userPrompt,
    input_mode: step.inputMode, output_format: step.outputFormat, purpose: step.purpose, description_policy: step.descriptionPolicy, temperature: null }] });

function fixture(respond = (call) => call.url.pathname.endsWith("llm_models") ? [model] : canonical()) {
  const calls = [];
  const repo = new StandaloneChainRepository({ url: "https://example.supabase.co", publishableKey: "sb_publishable_test",
    fetchImpl: async (url, options) => {
      const call = { url: new URL(url), ...options, body: options.body ? JSON.parse(options.body) : undefined };
      calls.push(call);
      const result = await respond(call);
      return result instanceof Response ? result : Response.json(result);
    } });
  return { repo, calls };
}

test("standalone chain validation accepts explicit earlier outputs and named variables while preserving prompt text", () => {
  const result = validateChainInput({ ...input, name: "  Chain  ", steps: [step, { ...step, id: SECOND, name: "Write", userPrompt: "Use {{previous}} and {{step:1}}\n{{image_description}} {{additional_context}}" }] });
  assert.equal(result.name, "Chain");
  assert.equal(validateChainInput({ ...input, steps: [{ ...step, modelId: 2147483648 }] }).steps[0].modelId, 2147483648);
  assert.equal(result.steps[1].userPrompt, "Use {{previous}} and {{step:1}}\n{{image_description}} {{additional_context}}");
  for (const change of [
    { steps: [] }, { steps: [step, step] }, { steps: [{ ...step, userPrompt: "{{step:1}}" }] },
    { steps: [{ ...step, userPrompt: "{{var:bad-name}}" }] }, { steps: [{ ...step, userPrompt: "{{unknown}}" }] },
    { steps: [{ ...step, userPrompt: "{{var:constructor}}" }] }, { steps: [{ ...step, userPrompt: "{{var:prototype}}" }] },
    { steps: [{ ...step, userPrompt: "{{input}" }] }, { steps: [{ ...step, modelId: "1" }] },
    { steps: [{ ...step, temperature: 3 }] }, { steps: [{ ...step, purpose: "image_description" }] },
    { steps: [{ ...step, descriptionPolicy: "if_missing" }] }, { apiKey: "private-key" },
  ]) assert.throws(() => validateChainInput({ ...input, ...change }), (error) => error.status === 400);
});

test("standalone saves use an atomic caller-authorized RPC with optimistic revisions and stripped responses", async () => {
  const { repo, calls } = fixture((call) => call.url.pathname.endsWith("llm_models") ? [model] : { ...canonical(call.body.p_id ? 2 : 1), private: "not-returned" });
  assert.deepEqual(await repo.create(TOKEN, input), canonical());
  assert.deepEqual(await repo.update(TOKEN, CHAIN, { ...input, expectedRevision: 1 }), canonical(2));
  const saves = calls.filter((call) => call.method === "POST");
  assert.deepEqual(saves[0].body, { p_id: null, p_expected_revision: null, p_definition: input });
  assert.deepEqual(saves[1].body, { p_id: CHAIN, p_expected_revision: 1, p_definition: input });
  for (const call of calls) {
    assert.equal(call.headers.apikey, "sb_publishable_test");
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(call.redirect, "error");
  }
  assert.equal(saves[0].url.pathname, "/rest/v1/rpc/nonchalant_save_chain");
  await assert.rejects(repo.update(TOKEN, CHAIN, input), (error) => error.status === 400);
  await assert.rejects(repo.create(TOKEN, { ...input, expectedRevision: 1 }), (error) => error.status === 400);
});

test("chain edits reject unavailable models, unsupported temperature and inconsistent save confirmations", async () => {
  const denied = fixture((call) => call.url.pathname.endsWith("llm_models") ? [{ ...model, is_temperature_supported: false }] : canonical());
  await assert.rejects(denied.repo.create(TOKEN, { ...input, steps: [{ ...step, temperature: 0.2 }] }), /does not support temperature/);
  assert.equal(denied.calls.length, 1);
  const missing = fixture((call) => call.url.pathname.endsWith("llm_models") ? [] : canonical());
  await assert.rejects(missing.repo.create(TOKEN, input), /available model/);
  for (const result of [{ ...canonical(), id: "bad" }, canonical(5), { ...canonical(), steps: [] }, { ...canonical(), name: "Different" }]) {
    const { repo } = fixture((call) => call.url.pathname.endsWith("llm_models") ? [model] : result);
    await assert.rejects(repo.update(TOKEN, CHAIN, { ...input, expectedRevision: 1 }), (error) => error.status === 502);
  }
});

test("chain lists and lookups return canonical ordered definitions without upstream private fields", async () => {
  const row = database();
  row.private = "private-data";
  const second = { ...row.nonchalant_chain_steps[0], id: SECOND, position: 1, name: "Write", user_prompt: "{{step:1}}" };
  row.nonchalant_chain_steps.unshift(second);
  const { repo, calls } = fixture(() => [row]);
  const list = await repo.list(TOKEN);
  assert.equal(list[0].steps[0].id, STEP);
  assert.equal(list[0].steps[1].id, SECOND);
  assert.ok(!JSON.stringify(list).includes("private-data"));
  assert.equal((await repo.get(TOKEN, CHAIN)).id, CHAIN);
  assert.equal(calls[1].url.searchParams.get("id"), `eq.${CHAIN}`);
  const empty = fixture(() => []);
  assert.deepEqual(await empty.repo.list(TOKEN), []);
  await assert.rejects(empty.repo.get(TOKEN, CHAIN), (error) => error.status === 404);
  await assert.rejects(empty.repo.get(TOKEN, "invalid"), (error) => error.status === 400);
  const bad = fixture(() => [{ ...database(), nonchalant_chain_steps: [{ ...database().nonchalant_chain_steps[0], position: 1 }] }]);
  await assert.rejects(bad.repo.list(TOKEN), (error) => error.status === 502);
});

test("database errors are sanitized and stale revisions are distinguished from denied access", async () => {
  for (const [status, code, message, expected] of [
    [400, "P0001", "NONCHALANT_CHAIN_STALE", 409], [400, "P0002", "private-row", 404],
    [403, "42501", "private-secret", 403], [401, "P0001", "NONCHALANT_CHAIN_STALE", 401],
    [409, "23503", "private-model", 400], [400, "P0001", "private-other", 502], [500, "XX000", "private-secret", 502],
  ]) {
    const { repo } = fixture((call) => call.url.pathname.endsWith("llm_models") ? [model] : Response.json({ code, message }, { status }));
    await assert.rejects(repo.update(TOKEN, CHAIN, { ...input, expectedRevision: 1 }), (error) => {
      assert.equal(error.status, expected); assert.ok(!error.message.includes("private-")); return true;
    });
  }
  const { repo, calls } = fixture();
  await assert.rejects(repo.list(""), (error) => error.status === 401);
  assert.equal(calls.length, 0);
});

test("chain image inputs read only the caller's visible metadata without changing course image records", async () => {
  const { repo, calls } = fixture(() => [{ id: IMAGE, url: "https://example.supabase.co/storage/v1/object/public/images/example.png", image_description: "Existing", additional_context: null, hidden: "private" }]);
  assert.equal((await repo.getImage(TOKEN, IMAGE)).description, "Existing");
  assert.equal(calls[0].url.searchParams.get("id"), `eq.${IMAGE}`);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].body, undefined);
  const absent = fixture(() => []);
  await assert.rejects(absent.repo.getImage(TOKEN, IMAGE), (error) => error.status === 404);
});
