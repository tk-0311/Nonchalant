import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseRepository } from "../src/supabase.js";

const TOKEN = "verified-user-jwt";
const model = { id: 8, name: "Caption model", provider_model_id: "model-v1", llm_provider_id: 1, is_temperature_supported: true };
const step = {
  id: 11, humor_flavor_id: 2, humor_flavor_step_type_id: 1,
  llm_input_type_id: 1, llm_output_type_id: 1, llm_model_id: 8,
  llm_system_prompt: "Write captions.", llm_user_prompt: "{{image_description}}",
  llm_temperature: 0.5, order_by: 1, is_hidden: false,
};

function fixture(overrides = {}, failures = {}) {
  const calls = [];
  const tables = {
    humor_flavors: [{ id: 2, slug: "dry" }, { id: 4, slug: "warm" }],
    llm_models: [model],
    humor_flavor_steps: [step, { ...step, id: 12, humor_flavor_id: 4 }],
    llm_input_types: [{ id: 1, slug: "image_and_text" }],
    llm_output_types: [{ id: 1, slug: "JSON" }],
    humor_flavor_step_types: [{ id: 1, slug: "generate-captions" }],
    humor_flavor_mix: [{ id: 1, humor_flavor_id: 2, caption_count: 2 }],
    ...overrides,
  };
  const repo = new SupabaseRepository({
    url: "https://example.supabase.co", publishableKey: "sb_publishable_test",
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      const table = url.pathname.split("/").at(-1);
      if (failures[table]) {
        const failure = failures[table];
        if (failure instanceof Error) throw failure;
        return Response.json(failure.body, { status: failure.status });
      }
      let rows = tables[table];
      if (Array.isArray(rows)) {
        const filter = url.searchParams.get("humor_flavor_id");
        if (filter?.startsWith("in.(")) {
          const ids = filter.slice(4, -1).split(",");
          rows = rows.filter((row) => !row || ids.includes(String(row.humor_flavor_id)));
        }
        const offset = Number(url.searchParams.get("offset") || 0), limit = Number(url.searchParams.get("limit") || 500);
        rows = rows.slice(offset, offset + limit);
      }
      return Response.json(rows);
    },
  });
  return { repo, calls };
}

test("prompt chain catalog uses caller credentials and returns ordered sanitized chain definitions", async () => {
  const { repo, calls } = fixture({
    humor_flavor_steps: [
      { ...step, id: 14, order_by: 2, llm_user_prompt: "Use {{previous}} and {{step:1}}", apiKey: "private-extra-field" },
      { ...step, id: 13, order_by: 1, is_hidden: true },
      { ...step, id: 12, order_by: 1 },
    ],
    humor_flavor_mix: [
      { id: 1, humor_flavor_id: 2, caption_count: 2 },
      { id: 2, humor_flavor_id: 2, caption_count: 1 },
      { id: 3, humor_flavor_id: 4, caption_count: 0 },
    ],
  });
  const chains = await repo.listPromptChains(TOKEN);
  assert.deepEqual(chains.map((chain) => chain.id), [2, 4]);
  assert.deepEqual(chains[0].steps.map((item) => item.id), [12, 13, 14]);
  assert.equal(chains[0].steps[1].hidden, true);
  assert.equal(chains[0].steps[0].inputType, "image-and-text");
  assert.equal(chains[0].steps[0].outputType, "json");
  assert.equal(chains[0].captionCount, 3);
  assert.equal(chains[0].inMix, true);
  assert.equal(chains[1].captionCount, 1);
  assert.equal(chains[1].inMix, false);
  assert.deepEqual(chains[0].issues, []);
  assert.ok(!JSON.stringify(chains).includes("private-extra-field"));
  assert.deepEqual(Object.keys(chains[0].steps[0]).sort(), ["hidden", "id", "inputType", "issues", "modelId", "order", "outputType", "stepType", "systemPrompt", "temperature", "userPrompt"].sort());
  for (const call of calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers.apikey, "sb_publishable_test");
    assert.equal(call.redirect, "error");
    assert.ok(!call.url.pathname.includes("credentials"));
    assert.ok(!call.url.searchParams.get("select").includes("*"));
  }
  const stepsCall = calls.find((call) => call.url.pathname.endsWith("humor_flavor_steps"));
  assert.equal(stepsCall.url.searchParams.get("humor_flavor_id"), "in.(2,4)");
  assert.equal(stepsCall.url.searchParams.get("order"), "order_by.asc,id.asc");
});

test("invalid chain definitions remain browsable with clear issues instead of rejecting valid chains", async () => {
  const { repo } = fixture({ humor_flavor_steps: [
    { ...step, llm_temperature: 3, llm_user_prompt: "{{step:1}} {{unsupported}}" },
    { ...step, id: 12, order_by: 2, llm_model_id: 999, llm_input_type_id: 999, llm_output_type_id: 999, humor_flavor_step_type_id: 999, llm_system_prompt: "", llm_user_prompt: "" },
    { ...step, id: 13, humor_flavor_id: 4 },
  ] });
  const [invalid, valid] = await repo.listPromptChains(TOKEN);
  assert.ok(invalid.issues.length);
  assert.match(invalid.steps[0].issues.join(" "), /Temperature/);
  assert.match(invalid.steps[0].issues.join(" "), /unsupported placeholder/);
  assert.match(invalid.steps[0].issues.join(" "), /unavailable earlier step/);
  assert.equal(invalid.steps[0].temperature, null);
  assert.match(invalid.steps[1].issues.join(" "), /available registered model/);
  assert.match(invalid.steps[1].issues.join(" "), /input type/);
  assert.match(invalid.steps[1].issues.join(" "), /output type/);
  assert.match(invalid.steps[1].issues.join(" "), /step type/);
  assert.match(invalid.steps[1].issues.join(" "), /nonempty prompts/);
  assert.deepEqual(valid.issues, []);
});

test("catalog mirrors caption count limits, invalid global mixes, empty chains and unsupported temperature", async () => {
  const noTemperature = fixture({
    llm_models: [{ ...model, is_temperature_supported: false }],
    humor_flavor_steps: [{ ...step, llm_temperature: 99 }],
    humor_flavor_mix: [{ id: 1, humor_flavor_id: 2, caption_count: 30 }, { id: 2, humor_flavor_id: 2, caption_count: 30 }],
  });
  const [overCount, empty] = await noTemperature.repo.listPromptChains(TOKEN);
  assert.equal(overCount.captionCount, 60);
  assert.match(overCount.issues.join(" "), /more than 50/);
  assert.equal(overCount.steps[0].temperature, null);
  assert.deepEqual(overCount.steps[0].issues, []);
  assert.match(empty.issues.join(" "), /between 1 and 20/);
  const invalid = await fixture({ humor_flavor_mix: [{ id: 1, humor_flavor_id: 2, caption_count: -1 }] }).repo.listPromptChains(TOKEN);
  for (const chain of invalid) assert.match(chain.issues.join(" "), /humor mix contains an invalid caption count/);
});

test("empty accessible chain catalogs avoid unnecessary reads and anonymous requests never reach Supabase", async () => {
  const { repo, calls } = fixture({ humor_flavors: [] });
  assert.deepEqual(await repo.listPromptChains(TOKEN), []);
  assert.equal(calls.length, 1);
  await assert.rejects(repo.listPromptChains(""), /Sign in/);
  assert.equal(calls.length, 1);
});

test("catalogs larger than 500 flavors are complete and step filters are split into bounded batches", async () => {
  const flavors = Array.from({ length: 684 }, (_, index) => ({ id: index + 1, slug: `flavor-${index + 1}` }));
  const { repo, calls } = fixture({ humor_flavors: flavors, humor_flavor_steps: [] });
  const chains = await repo.listPromptChains(TOKEN);
  assert.equal(chains.length, 684);
  assert.equal(chains.at(-1).id, 684);
  const stepCalls = calls.filter((call) => call.url.pathname.endsWith("humor_flavor_steps"));
  assert.equal(stepCalls.length, 7);
  const requested = stepCalls.flatMap((call) => {
    const ids = call.url.searchParams.get("humor_flavor_id").slice(4, -1).split(",");
    assert.ok(ids.length <= 100);
    return ids.map(Number);
  });
  assert.deepEqual(requested, flavors.map((flavor) => flavor.id));
});

test("structurally malformed catalog rows are rejected with sanitized errors", async () => {
  for (const overrides of [
    { humor_flavors: { secret: "private-error-body" } },
    { humor_flavors: [null] },
    { humor_flavors: [{ id: "2", slug: "dry", secret: "private-error-body" }] },
    { humor_flavor_steps: [null] },
    { llm_input_types: [{ id: 1, slug: { private: "private-error-body" } }] },
  ]) {
    await assert.rejects(fixture(overrides).repo.listPromptChains(TOKEN), (error) => {
      assert.equal(error.status, 502);
      assert.ok(!error.message.includes("private-error-body"));
      return true;
    });
  }
});

test("exact missing chain-table errors produce an actionable setup catalog without exposing upstream details", async () => {
  for (const [code, status] of [["PGRST205", 404], ["42P01", 400]]) {
    const { repo } = fixture({}, {
      humor_flavor_steps: { status, body: { code, message: "private-upstream-table-detail" } },
    });
    const chains = await repo.listPromptChains(TOKEN);
    assert.equal(chains.length, 2);
    for (const chain of chains) {
      assert.deepEqual(chain.steps, []);
      assert.equal(chain.captionCount, 1);
      assert.equal(chain.inMix, false);
      assert.match(chain.issues.join(" "), /Prompt chain storage is not set up in this Supabase project/);
    }
    assert.ok(!JSON.stringify(chains).includes("private-upstream-table-detail"));
    // Other consumers still receive the error; only the catalog has a fallback.
    await assert.rejects(repo.rows(TOKEN, "humor_flavor_steps"), (error) => error.missingRelation === true);
  }
});

test("missing tables never mask authentication, network, unrelated missing records or model-registry failures", async () => {
  const missing = { status: 404, body: { code: "PGRST205", message: "private-upstream-detail" } };
  for (const [failures, status] of [
    [{ humor_flavor_steps: missing, llm_input_types: { status: 403, body: { code: "PGRST205" } } }, 403],
    [{ humor_flavor_steps: missing, llm_input_types: { status: 401, body: { code: "PGRST205" } } }, 401],
    [{ humor_flavor_steps: missing, llm_input_types: new Error("private-network-detail") }, 503],
    [{ humor_flavor_steps: { status: 404, body: { code: "PGRST116" } } }, 503],
    [{ humor_flavor_steps: missing, llm_models: missing }, 503],
  ]) {
    await assert.rejects(fixture({}, failures).repo.listPromptChains(TOKEN), (error) => {
      assert.equal(error.status, status);
      assert.ok(!error.message.includes("private-"));
      return true;
    });
  }
});
