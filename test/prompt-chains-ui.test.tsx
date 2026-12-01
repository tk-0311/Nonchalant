import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PromptChains, buildChainRunInput, buildChainDraftInput, chainRunSubmission, promptChainReadiness } from "../client/PromptChains";
import type { PromptChainsProps } from "../client/PromptChains";
import type { ChainPreview } from "../client/types";

const CHAIN = "11111111-1111-4111-8111-111111111111";
const STEP = "22222222-2222-4222-8222-222222222222";
const IMAGE = "33333333-abcd-4333-8333-333333333333";
let saves = 0, runs = 0, previews = 0;
const props: PromptChainsProps = {
  chains: [{
    id: CHAIN, name: "<script>My chain</script>", description: "A reusable sequence", revision: 3,
    createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z",
    steps: [{ id: STEP, name: "Write <captions>", modelId: 3, systemPrompt: "You find <funny> details.",
      userPrompt: "Use {{input}} and {{var:tone}}.", temperature: 0.4,
      inputMode: "text", outputFormat: "json", purpose: "general", descriptionPolicy: "always" }],
  }],
  models: [{ id: 3, name: "Caption model", provider_model_id: "exact-model-v2", llm_provider_id: 1, is_temperature_supported: true }],
  providers: [{ id: 1, name: "OpenAI", api_adapter: "openai", api_base_url: null,
    connection: { adapter: "openai", hasKey: true, last4: "KEY4" } }],
  busy: false,
  onSave: async () => { saves++; }, onRun: async () => { runs++; },
  onPreview: async () => { previews++; return {} as ChainPreview; },
};

test("standalone chain rendering exposes editing and text/image runs without invoking mutations", () => {
  const before = [saves, runs, previews];
  const html = renderToStaticMarkup(<PromptChains {...props} />);
  assert.match(html, /aria-label="Steps in execution order"/);
  assert.match(html, /Write &lt;captions&gt;/);
  assert.match(html, /Caption model/);
  assert.match(html, /View prompt templates for step 1/);
  assert.match(html, /You find &lt;funny&gt; details\./);
  assert.match(html, /&lt;script&gt;My chain&lt;\/script&gt;/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("KEY4"));
  assert.match(html, /Revision 3/);
  assert.match(html, /Edit chain/);
  assert.match(html, /Clone/);
  assert.match(html, /New chain/);
  assert.match(html, /Preview inputs/);
  assert.match(html, /type="submit"[^>]*>Run chain/);
  assert.match(html, /id="chain-run-input"/);
  assert.match(html, /id="chain-run-image"/);
  assert.ok(!html.includes("Study ID"));
  assert.ok(!html.includes("Humor flavors"));
  assert.deepEqual([saves, runs, previews], before);
});

test("run input accepts optional images and bounded named variables, with deterministic serialization", () => {
  assert.deepEqual(buildChainRunInput("hello", " " + IMAGE.toUpperCase() + " ", '{"z":"last","a":"first"}'), {
    input: "hello", imageId: IMAGE, variables: { a: "first", z: "last" },
  });
  assert.deepEqual(buildChainRunInput("", "", ""), { input: "", variables: {} });
  assert.throws(() => buildChainRunInput("x", "not-an-image", "{}"), /image UUID/);
  for (const variables of ['[]', 'null', '{"tone":7}', '{"bad key":"x"}', '{"_private":"x"}', '{"tone-mode":"dry"}',
    '{"constructor":"x"}', '{"prototype":"x"}', '{"__proto__":"x"}'])
    assert.throws(() => buildChainRunInput("x", "", variables), /Variables|variables/);
  assert.throws(() => buildChainRunInput("x".repeat(60001), "", "{}"), /60,000/);
  assert.equal(buildChainRunInput("x".repeat(60000), "", '{"tone_mode":"dry"}').input.length, 60000);
  const thirtyTwo = Object.fromEntries(Array.from({ length: 32 }, (_, index) => ["variable_" + index, "value"]));
  assert.equal(Object.keys(buildChainRunInput("", "", JSON.stringify(thirtyTwo)).variables).length, 32);
  assert.throws(() => buildChainRunInput("", "", JSON.stringify({ ...thirtyTwo, extra: "value" })), /32 variables/);
  assert.throws(() => buildChainRunInput("x".repeat(60000), "", JSON.stringify({ a: "a".repeat(12000), b: "b".repeat(12000), c: "c".repeat(12000), d: "d".repeat(12000) })), /100,000/);
});

test("readiness permits reused descriptions without a provider call and protects other steps", () => {
  const chain = props.chains[0];
  assert.deepEqual(promptChainReadiness(chain, props.models, props.providers), []);
  assert.match(promptChainReadiness(chain, [], props.providers).join(" "), /available model/);
  const missingKeys = [{ ...props.providers[0], connection: null }];
  assert.match(promptChainReadiness(chain, props.models, missingKeys).join(" "), /API key/);
  const cached = { ...chain, steps: [{ ...chain.steps[0], purpose: "image_description" as const,
    inputMode: "image" as const, outputFormat: "text" as const, descriptionPolicy: "if_missing" as const }] };
  assert.match(promptChainReadiness(cached, props.models, missingKeys).join(" "), /API key/);
  const preview: ChainPreview = { chainId: CHAIN, revision: 3, image: { id: IMAGE, url: null, description: "Saved description", additionalContext: null },
    issues: [], steps: [{ id: STEP, name: "Describe", systemPrompt: "", userPrompt: "", willReuseDescription: true, issues: [] }] };
  assert.deepEqual(promptChainReadiness(cached, props.models, missingKeys, preview), []);
  assert.match(promptChainReadiness(chain, props.models, [{ ...props.providers[0],
    connection: { ...props.providers[0].connection!, needsKeyUpdate: true } }]).join(" "), /Update OpenAI/);
});

test("uncertain run submissions retain keys across equivalent image IDs and variable ordering", () => {
  let generated = 0;
  const createKey = () => "submission-" + (++generated);
  const input = buildChainRunInput("hello", IMAGE, '{"z":"last","a":"first"}');
  const pending = chainRunSubmission(CHAIN, input, null, createKey);
  const equivalent = buildChainRunInput("hello", IMAGE.toUpperCase(), '{"a":"first","z":"last"}');
  assert.equal(chainRunSubmission(CHAIN, equivalent, pending, createKey), pending);
  assert.equal(generated, 1);
  assert.notEqual(chainRunSubmission(STEP, equivalent, pending, createKey).key, pending.key);
  assert.notEqual(chainRunSubmission(CHAIN, { ...equivalent, input: "changed" }, pending, createKey).key, pending.key);
});

test("draft validation preserves revisions, rejects forward references and normalizes description steps", () => {
  const { name, description, steps } = props.chains[0];
  const input = { name: "  " + name + "  ", description, steps, expectedRevision: 3 };
  const validated = buildChainDraftInput(input, props.models);
  assert.equal(validated.name, name);
  assert.equal(validated.expectedRevision, 3);
  assert.throws(() => buildChainDraftInput({ ...input, steps: [] }, props.models), /1 and 20/);
  assert.throws(() => buildChainDraftInput({ ...input, steps: [...steps, ...steps] }, props.models), /identity/);
  assert.throws(() => buildChainDraftInput({ ...input, steps: [{ ...steps[0], userPrompt: "{{step:1}}" }] }, props.models), /not run yet/);
  assert.throws(() => buildChainDraftInput({ ...input, steps: [{ ...steps[0], userPrompt: "{{unknown}}" }] }, props.models), /unsupported/);
  for (const prompt of ["{{var:tone-mode}}", "{{var:constructor}}", "{{var:prototype}}", "{{var:__proto__}}"])
    assert.throws(() => buildChainDraftInput({ ...input, steps: [{ ...steps[0], userPrompt: prompt }] }, props.models), /unsupported/);
  for (const prompt of ["{{input", "input}}", "{{}}"])
    assert.throws(() => buildChainDraftInput({ ...input, steps: [{ ...steps[0], userPrompt: prompt }] }, props.models), /incomplete/);
  assert.throws(() => buildChainDraftInput(input, []), /available model/);
  const descriptionStep = buildChainDraftInput({ ...input, steps: [{ ...steps[0], purpose: "image_description", outputFormat: "json",
    inputMode: "text", descriptionPolicy: "if_missing" }] }, props.models).steps[0];
  assert.equal(descriptionStep.inputMode, "image");
  assert.equal(descriptionStep.outputFormat, "text");
  assert.equal(descriptionStep.descriptionPolicy, "if_missing");
  assert.equal(buildChainDraftInput(input, [{ ...props.models[0], is_temperature_supported: false }]).steps[0].temperature, null);
});

test("empty and busy workspaces provide creation guidance and disable running while locked", () => {
  const empty = renderToStaticMarkup(<PromptChains {...props} chains={[]} />);
  assert.match(empty, /Build your first chain/);
  assert.match(empty, /Create chain/);
  assert.ok(!empty.includes('type="submit"'));
  const busy = renderToStaticMarkup(<PromptChains {...props} busy />);
  assert.match(busy, /id="chain-run-input"[^>]*disabled=""/);
  assert.match(busy, /id="chain-run-image"[^>]*disabled=""/);
  assert.match(busy, /type="submit"[^>]*disabled=""/);
});
