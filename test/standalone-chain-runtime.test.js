import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createCipher } from "../src/crypto.js";
import { loadConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import { JobService, publicJob } from "../src/jobs.js";
import { SqliteStore } from "../src/store.js";
import { ImageDescriptionCache } from "../src/description-cache.js";
import {
  prepareStandaloneChain,
  renderStandalonePrompt,
  validateChainRunInput,
} from "../src/chain-plan.js";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CHAIN = "33333333-3333-4333-8333-333333333333";
const IMAGE = "44444444-4444-4444-8444-444444444444";
const TOKEN = "verified.supabase.user-token";
const KEY = "private-provider-key-never-in-history";
const MODEL = {
  id: 2, name: "Test model", provider_model_id: "test-model",
  llm_provider_id: 1, is_temperature_supported: true,
};
const PROVIDER = { id: 1, name: "OpenAI", api_adapter: "openai", api_base_url: null };

const definition = (overrides = {}) => ({
  id: randomUUID(), name: "Generate", modelId: MODEL.id,
  systemPrompt: "You follow the supplied instructions.", userPrompt: "{{input}}",
  inputMode: "text", outputFormat: "text", purpose: "general",
  descriptionPolicy: "always", temperature: null, ...overrides,
});

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "nonchalant-standalone-chain-"));
  const store = await SqliteStore.open(directory);
  const generated = [], resolved = [], descriptionSaves = [], imageLoads = [];
  let admin = true;
  const service = new JobService({
    store,
    cipher: createCipher("ab".repeat(32)),
    config: { ...loadConfig({}), supabaseUrl: "https://example.supabase.co", compatibleHosts: [], imageHosts: [] },
    repository: {
      verifyUser: async (token) => { assert.equal(token, TOKEN); return { id: USER }; },
      listProviders: async (token) => { assert.equal(token, TOKEN); return [PROVIDER]; },
      saveCaptionResults: async () => assert.fail("A standalone chain must not save study captions."),
    },
    vault: {
      isAdmin: async (token, userId) => { assert.equal(token, TOKEN); assert.equal(userId, USER); return admin; },
      resolve: async (provider, token) => {
        assert.equal(token, TOKEN);
        resolved.push(provider);
        if (options.noKey) throw new HttpError(409, "No provider key configured.");
        return { adapter: "openai", apiKey: KEY, baseUrl: null };
      },
    },
    descriptionStore: {
      saveImageDescription: async (token, imageId, description, saveOptions) => {
        assert.equal(token, TOKEN);
        assert.equal(imageId, IMAGE);
        descriptionSaves.push(description);
        await options.saveDescription?.(description, descriptionSaves.length, saveOptions, store);
      },
    },
    imageLoader: async (image) => {
      imageLoads.push(image);
      return { base64: "YWJj", mimeType: "image/png" };
    },
    generate: async (input) => {
      assert.equal(input.apiKey, KEY);
      generated.push(input);
      return options.generate
        ? options.generate(input, generated.length)
        : { text: "Generated result", usage: { inputTokens: 4, outputTokens: 3 } };
    },
  });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function create(steps, settings = {}) {
    const input = settings.input ?? "an ordinary photo";
    const variables = settings.variables ?? {};
    const image = settings.image ?? {};
    const plan = {
      kind: "chain", chain: { id: CHAIN, name: "Standalone test", revision: 1 },
      imageIds: image.id ? [image.id] : [],
      tasks: [{
        id: randomUUID(), imageId: image.id ?? null, image, input, variables,
        steps: steps.map((step, index) => ({
          id: index + 1, model: { ...MODEL }, systemPrompt: step.systemPrompt,
          userPrompt: step.userPrompt, temperature: step.temperature,
          includeImage: step.inputMode === "image", outputType: step.outputFormat,
          chainStep: { ...step },
        })),
      }],
    };
    const request = { chainId: CHAIN, input, variables, ...(image.id ? { imageId: image.id } : {}) };
    const idempotencyKey = settings.idempotencyKey ?? randomUUID();
    const job = await service.create({ userId: USER, token: TOKEN, idempotencyKey, request, plan: async () => plan });
    return { job, plan, request, idempotencyKey };
  }
  return { service, store, generated, resolved, descriptionSaves, imageLoads, create, revoke: () => { admin = false; } };
}

test("standalone chains pass explicit outputs and variables, preserve snapshots and expose owner-only sanitized traces", async (t) => {
  const f = await fixture(t, { generate: async (_input, count) => ({
    text: count === 1 ? "A surprising idea" : '{"caption":"The final joke"}',
    usage: { inputTokens: count * 10, outputTokens: count * 2 },
  }) });
  const { job, plan, request, idempotencyKey } = await f.create([
    definition({ name: "Ideas", userPrompt: "Find {{var:tone}} ideas for {{input}}", temperature: 0.4 }),
    definition({ name: "Caption", userPrompt: "Use {{previous}} and {{step:1}}", outputFormat: "json" }),
  ], { variables: { tone: "dry" } });
  plan.chain.name = "A later edit";
  plan.tasks[0].steps[0].userPrompt = "Changed after acceptance";
  const duplicate = await f.service.create({
    userId: USER, token: TOKEN, request, idempotencyKey,
    plan: async () => assert.fail("An accepted submission must keep its original plan."),
  });
  assert.equal(duplicate.id, job.id);
  await f.service.run(job.id);
  const stored = await f.service.get(job.id, USER);
  const visible = publicJob(stored);
  assert.equal(visible.status, "completed");
  assert.equal(visible.kind, "chain");
  assert.equal(visible.chain.name, "Standalone test");
  assert.equal(visible.chain.revision, 1);
  assert.equal(f.generated[0].prompt, "Find dry ideas for an ordinary photo");
  assert.equal(f.generated[0].temperature, 0.4);
  assert.match(f.generated[1].prompt, /^Use A surprising idea and A surprising idea\n\nReturn only valid JSON/);
  assert.equal(visible.output, '{"caption":"The final joke"}');
  const traces = visible.tasks[0].steps;
  assert.deepEqual(traces.map((step) => step.status), ["completed", "completed"]);
  assert.equal(traces[0].userPrompt, f.generated[0].prompt);
  assert.equal(traces[0].output, "A surprising idea");
  assert.deepEqual(traces[0].usage, { inputTokens: 10, outputTokens: 2 });
  assert.ok(traces[0].durationMs >= 0);
  for (const secret of [KEY, TOKEN, '"apiKey"', '"envelope"', '"connectionIdentity"'])
    assert.ok(!JSON.stringify(visible).includes(secret));
  assert.ok(!JSON.stringify(stored).includes(TOKEN));
  await assert.rejects(f.service.get(job.id, OTHER), /could not be found/);
  assert.deepEqual(await f.service.list(OTHER), []);
  assert.equal(publicJob(stored, { detail: false }).tasks, undefined);
});

test("invalid intermediate JSON requires explicit retry without repeating earlier successful calls", async (t) => {
  const f = await fixture(t, { generate: async (_input, count) => ({
    text: ["A retained idea", "not JSON", '{"angle":"valid"}', "The finished caption"][count - 1],
  }) });
  const { job } = await f.create([
    definition({ name: "Idea" }),
    definition({ name: "Structured angle", userPrompt: "Structure {{previous}}", outputFormat: "json" }),
    definition({ name: "Final caption", userPrompt: "Caption {{previous}}" }),
  ]);
  await f.service.run(job.id);
  const failed = publicJob(await f.service.get(job.id, USER));
  assert.equal(failed.status, "failed");
  assert.equal(f.generated.length, 2);
  assert.equal(failed.tasks[0].steps[0].status, "completed");
  assert.equal(failed.tasks[0].steps[1].status, "failed");
  assert.equal(failed.progress.completedSteps, 1);
  assert.equal(failed.tasks[0].completedSteps, 1);
  assert.equal(failed.tasks[0].steps[1].output, "not JSON");
  assert.match(failed.tasks[0].error, /JSON/i);
  await f.service.retry(job.id, USER, TOKEN);
  await f.service.run(job.id);
  const completed = publicJob(await f.service.get(job.id, USER));
  assert.equal(completed.status, "completed");
  assert.equal(f.generated.length, 4);
  assert.equal(completed.tasks[0].steps[1].status, "completed");
  assert.equal(completed.tasks[0].steps[1].error, null);
  assert.match(f.generated[2].prompt, /^Structure A retained idea\n\nReturn only valid JSON/);
  assert.equal(f.generated[3].prompt, 'Caption {"angle":"valid"}');
});

test("recovery validates a checkpointed JSON response before advancing without repeating the paid response", async (t) => {
  for (const [checkpoint, valid] of [['{"angle":"saved"}', true], ["Malformed saved JSON", false]]) {
    const f = await fixture(t);
    const structured = definition({ name: "Structured", outputFormat: "json" });
    const { job } = await f.create([structured, definition({ userPrompt: "Use {{previous}}" })]);
    const task = job.tasks[0];
    task.outputs = [checkpoint];
    task.pendingValidationIndex = 0;
    task.inFlightStep = false;
    task.status = "running";
    task.stepTraces = [{
      stepId: structured.id, name: structured.name, modelId: MODEL.id,
      modelName: MODEL.name, providerName: PROVIDER.name, status: "running",
      systemPrompt: structured.systemPrompt, userPrompt: "an ordinary photo",
      output: checkpoint, error: null, startedAt: new Date().toISOString(),
      completedAt: null, durationMs: null, usage: null,
    }];
    await f.store.set(`job:${job.id}`, job);
    await f.service.run(job.id);
    const visible = publicJob(await f.service.get(job.id, USER));
    assert.equal(visible.status, valid ? "completed" : "failed");
    assert.equal(f.generated.length, valid ? 1 : 0);
    if (valid) assert.equal(f.generated[0].prompt, 'Use {"angle":"saved"}');
    else assert.match(visible.tasks[0].error, /JSON/i);
  }
});

test("saved description policies reuse cached text without provider credentials, downloading an image or persisting again", async (t) => {
  for (const policy of ["if_missing", "saved_only"]) {
    const f = await fixture(t, { noKey: true });
    const { job } = await f.create([
      definition({ purpose: "image_description", inputMode: "image", descriptionPolicy: policy }),
    ], { image: { id: IMAGE, url: "https://example.test/image.png", image_description: "A saved description" } });
    await f.service.run(job.id);
    const visible = publicJob(await f.service.get(job.id, USER));
    assert.equal(visible.status, "completed");
    assert.equal(visible.output, "A saved description");
    assert.equal(visible.tasks[0].steps[0].status, "skipped");
    assert.equal(f.resolved.length, 0);
    assert.equal(f.generated.length, 0);
    assert.equal(f.imageLoads.length, 0);
    assert.equal(f.descriptionSaves.length, 0);
  }
});

test("a description save failure retains paid output and retries persistence before the next model call", async (t) => {
  const f = await fixture(t, {
    generate: async (_input, count) => ({ text: count === 1 ? "A newly generated description" : "A caption using the new description" }),
    saveDescription: async (_description, attempt) => { if (attempt === 1) throw new HttpError(503, "Image description save is temporarily unavailable."); },
  });
  const { job } = await f.create([
    definition({ name: "Describe", purpose: "image_description", inputMode: "image", descriptionPolicy: "always", userPrompt: "Describe this image" }),
    definition({ name: "Caption", userPrompt: "Caption {{image_description}} using {{previous}}" }),
  ], { image: { id: IMAGE, url: "https://example.test/image.png", image_description: "The old description" } });
  await f.service.run(job.id);
  const failed = await f.service.get(job.id, USER);
  assert.equal(publicJob(failed).status, "failed");
  assert.equal(publicJob(failed).progress.completedSteps, 0);
  assert.equal(f.generated.length, 1);
  assert.equal(f.descriptionSaves.length, 1);
  assert.equal(failed.tasks[0].outputs[0], "A newly generated description");
  await f.service.retry(job.id, USER, TOKEN);
  await f.service.run(job.id);
  const completed = publicJob(await f.service.get(job.id, USER));
  assert.equal(completed.status, "completed");
  assert.equal(f.generated.length, 2);
  assert.equal(completed.tasks[0].steps[0].status, "completed");
  assert.equal(completed.tasks[0].steps[0].error, null);
  assert.equal(f.imageLoads.length, 1);
  assert.deepEqual(f.descriptionSaves, ["A newly generated description", "A newly generated description"]);
  assert.equal(f.generated[1].prompt, "Caption A newly generated description using A newly generated description");
});

test("missing saved-only descriptions and revoked administrators never reach a provider", async (t) => {
  const f = await fixture(t);
  let accepted;
  try {
    ({ job: accepted } = await f.create([
      definition({ purpose: "image_description", inputMode: "image", descriptionPolicy: "saved_only" }),
    ], { image: { id: IMAGE, image_description: " " } }));
  } catch (failure) {
    assert.match(failure.message, /description/i);
  }
  if (accepted) {
    await f.service.run(accepted.id);
    assert.equal(publicJob(await f.service.get(accepted.id, USER)).status, "failed");
  }
  assert.equal(f.generated.length, 0);
  assert.equal(f.imageLoads.length, 0);
  const { job } = await f.create([definition()]);
  f.revoke();
  await f.service.run(job.id);
  assert.equal(publicJob(await f.service.get(job.id, USER)).status, "failed");
  assert.equal(f.generated.length, 0);
});

test("a lost description-save confirmation resumes idempotently after the cache already committed", async (t) => {
  const f = await fixture(t, {
    generate: async () => ({ text: "A cached scene" }),
    saveDescription: async (description, attempt, options, store) => {
      await new ImageDescriptionCache(store).save(USER, IMAGE, description, options);
      if (attempt === 1) throw new HttpError(503, "The save response was lost after committing.");
    },
  });
  const { job } = await f.create([
    definition({ purpose: "image_description", inputMode: "image", descriptionPolicy: "if_missing", userPrompt: "Describe the scene" }),
  ], { image: { id: IMAGE, url: "https://example.test/image.png", image_description: null } });
  await f.service.run(job.id);
  assert.equal(publicJob(await f.service.get(job.id, USER)).status, "failed");
  assert.equal(await new ImageDescriptionCache(f.store).get(USER, IMAGE, "https://example.test/image.png"), "A cached scene");
  await f.service.retry(job.id, USER, TOKEN);
  await f.service.run(job.id);
  assert.equal(publicJob(await f.service.get(job.id, USER)).status, "completed");
  assert.equal(f.generated.length, 1);
  assert.equal(f.imageLoads.length, 1);
});

test("provider failures retain safe rendered prompts and never automatically repeat a failed paid call", async (t) => {
  const f = await fixture(t, { generate: async () => { throw new Error(`private upstream failure ${KEY} ${TOKEN}`); } });
  const { job } = await f.create([definition({ userPrompt: "Inspect {{input}}" })]);
  await f.service.run(job.id);
  const visible = publicJob(await f.service.get(job.id, USER));
  assert.equal(visible.status, "failed");
  const trace = visible.tasks[0].steps[0];
  assert.equal(trace.status, "failed");
  assert.equal(trace.userPrompt, "Inspect an ordinary photo");
  assert.ok(trace.startedAt);
  assert.ok(trace.completedAt);
  assert.equal(trace.output, null);
  assert.equal(trace.usage, null);
  assert.ok(!JSON.stringify(visible).includes(KEY));
  assert.ok(!JSON.stringify(visible).includes(TOKEN));
  assert.ok(!JSON.stringify(visible).includes("private upstream failure"));
  await f.service.run(job.id);
  assert.equal(f.generated.length, 1);
});

test("standalone prompt variables are normalized and substituted once without interpreting user data as templates", () => {
  const normalized = validateChainRunInput({
    input: "A photo", imageId: IMAGE.toUpperCase(), variables: { z: "last", a: "first" },
  });
  assert.equal(normalized.imageId, IMAGE);
  assert.deepEqual(Object.keys(normalized.variables), ["a", "z"]);
  assert.equal(renderStandalonePrompt("{{input}} / {{var:tone}} / {{step:1}}", {
    input: "{{previous}}", variables: { tone: "dry" }, outputs: ["An earlier idea"], image: {},
  }), "{{previous}} / dry / An earlier idea");
  assert.throws(() => renderStandalonePrompt("{{var:missing}}", { variables: {}, outputs: [], image: {}, input: "" }), /variable/i);
  assert.throws(() => renderStandalonePrompt("{{step:2}}", { variables: {}, outputs: ["Only one"], image: {}, input: "" }), /earlier|step/i);
  assert.throws(() => validateChainRunInput({ input: "", variables: JSON.parse('{"__proto__":"unsafe"}') }), /variable|unsupported|reserved/i);
  assert.throws(() => validateChainRunInput({ input: "", variables: { object: { unexpected: "value" } } }), /variable|string/i);
});

test("standalone planning uses a saved-image description and reports a missing cached-only description before a paid run", () => {
  const chain = {
    id: CHAIN, name: "Image chain", description: "", revision: 3,
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
    steps: [
      definition({ name: "Saved description", inputMode: "image", purpose: "image_description", descriptionPolicy: "saved_only" }),
      definition({ userPrompt: "Write a {{var:tone}} caption for {{previous}}" }),
    ],
  };
  const input = { input: "", imageId: IMAGE, variables: { tone: "dry" } };
  const image = { id: IMAGE, url: "https://example.test/image.png", description: "An existing scene", additionalContext: null };
  const prepared = prepareStandaloneChain(chain, input, [MODEL], image);
  assert.equal(prepared.plan.kind, "chain");
  assert.equal(prepared.plan.chain.revision, 3);
  assert.equal(prepared.preview.image.description, "An existing scene");
  assert.equal(prepared.preview.steps[0].willReuseDescription, true);
  assert.equal(prepared.plan.tasks[0].steps[0].chainStep.descriptionPolicy, "saved_only");
  const missing = prepareStandaloneChain(chain, input, [MODEL], { ...image, description: null });
  assert.match([...missing.preview.issues, ...missing.preview.steps.flatMap((step) => step.issues)].join(" "), /description/i);
});
