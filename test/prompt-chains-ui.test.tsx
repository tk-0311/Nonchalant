import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PromptChains, buildCaptionChainInput, captionChainSubmission, promptChainReadiness } from "../client/PromptChains";
import type { PromptChainsProps } from "../client/PromptChains";

const props: PromptChainsProps = {
  chains: [{
    id: 11, slug: "<script>funny-flavor</script>", captionCount: 2, inMix: true, issues: [],
    steps: [{
      id: 21, order: 10, modelId: 3, systemPrompt: "You find <funny> details.",
      userPrompt: "Use {{image_description}} and {{previous}}.", temperature: 0.4,
      inputType: "image-and-text", outputType: "json", stepType: "caption", hidden: true, issues: [],
    }],
  }],
  models: [{ id: 3, name: "Caption model", provider_model_id: "exact-model-v2", llm_provider_id: 1, is_temperature_supported: true }],
  providers: [{ id: 1, name: "OpenAI", api_adapter: "openai", api_base_url: null,
    connection: { adapter: "openai", hasKey: true, last4: "KEY4" } }],
  busy: false,
  onRun: async () => {},
};

test("prompt chains render ordered models and escaped templates without browser globals or key details", () => {
  const html = renderToStaticMarkup(<PromptChains {...props} />);
  assert.match(html, /aria-label="Steps in execution order"/);
  assert.match(html, /Step 1 · Caption model/);
  assert.match(html, /exact-model-v2/);
  assert.match(html, /image-and-text/);
  assert.match(html, /View prompt templates for step 1/);
  assert.match(html, /You find &lt;funny&gt; details\./);
  assert.match(html, /&lt;script&gt;funny-flavor&lt;\/script&gt;/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("KEY4"));
  assert.match(html, /Hidden in Chucklesome’s display; this step still runs/);
  assert.match(html, /\{\{image_description\}\}/);
  assert.match(html, /missing description is empty/);
  assert.match(html, /Calls real providers and saves private captions/);
  assert.match(html, /type="submit"[^>]*>Run caption chain/);
});

test("caption chain inputs validate study/image identity and keep image and set requests exclusive", () => {
  const chain = props.chains[0];
  const image = "11111111-ABCD-4111-8111-111111111111";
  assert.deepEqual(buildCaptionChainInput(chain, " 2 ", "image", image), {
    studyId: 2, humorFlavorSlug: chain.slug, imageId: image.toLowerCase(),
  });
  assert.deepEqual(buildCaptionChainInput(chain, "2", "set", "17"), {
    studyId: 2, humorFlavorSlug: chain.slug, studyImageSetId: 17,
  });
  for (const study of ["0", "-1", "1.5", "1e3", "9007199254740992", ""]) {
    assert.throws(() => buildCaptionChainInput(chain, study, "image", image), /study ID/);
  }
  assert.throws(() => buildCaptionChainInput(chain, "2", "image", "not-an-image-id"), /image UUID/);
  assert.throws(() => buildCaptionChainInput(chain, "2", "set", "0"), /image set ID/);
  assert.throws(() => buildCaptionChainInput({ ...chain, slug: "x".repeat(121) }, "2", "image", image), /usable slug/);
});

test("chain readiness detects unavailable models, missing configuration and rotated endpoint identities", () => {
  const chain = props.chains[0];
  assert.deepEqual(promptChainReadiness(chain, props.models, props.providers), []);
  assert.match(promptChainReadiness(chain, [], props.providers).join(" "), /available model/);
  assert.match(promptChainReadiness(chain, props.models, []).join(" "), /available provider/);
  assert.match(promptChainReadiness(chain, props.models, [{ ...props.providers[0], api_adapter: null }]).join(" "), /API settings/);
  assert.match(promptChainReadiness(chain, props.models, [{ ...props.providers[0], connection: null }]).join(" "), /API key/);
  const changed = [{ ...props.providers[0], connection: { ...props.providers[0].connection!, needsKeyUpdate: true } }];
  assert.match(promptChainReadiness(chain, props.models, changed).join(" "), /Update OpenAI/);
  const html = renderToStaticMarkup(<PromptChains {...props} providers={changed} />);
  assert.match(html, /Before running this chain/);
  assert.match(html, /type="submit"[^>]*disabled=""/);
  assert.match(promptChainReadiness({ ...chain, issues: ["Unsupported input"], steps: [] }, props.models, props.providers).join(" "), /Unsupported input.*no prompt steps/);
});

test("an uncertain caption submission retains its idempotency key for equivalent inputs", () => {
  const image = "11111111-abcd-4111-8111-111111111111";
  let generated = 0;
  const createKey = () => `submission-${++generated}`;
  const original = buildCaptionChainInput(props.chains[0], "2", "image", image);
  const pending = captionChainSubmission(original, null, createKey);
  // An identical chain selection or whitespace/case-only form edit still
  // represents the same paid job when acceptance of the first call is unknown.
  const equivalent = buildCaptionChainInput(props.chains[0], " 2 ", "image", image.toUpperCase());
  assert.equal(captionChainSubmission(equivalent, pending, createKey), pending);
  assert.equal(generated, 1);
  const changed = captionChainSubmission({ ...original, studyId: 3 }, pending, createKey);
  assert.notEqual(changed.key, pending.key);
  assert.equal(generated, 2);
});

test("empty and busy chain views retain usable guidance and prevent submitting work", () => {
  const empty = renderToStaticMarkup(<PromptChains {...props} chains={[]} />);
  assert.match(empty, /No prompt chains yet/);
  assert.match(empty, /Create a Humor Flavor and its steps in Chucklesome/);
  assert.ok(!empty.includes('type="submit"'));
  const busy = renderToStaticMarkup(<PromptChains {...props} busy />);
  assert.match(busy, /id="chain-study-id"[^>]*disabled=""/);
  assert.match(busy, /id="chain-image-id"[^>]*disabled=""/);
  assert.match(busy, /type="submit"[^>]*disabled=""/);
});
