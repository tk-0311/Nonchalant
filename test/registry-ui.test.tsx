import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Registry } from "../client/Registry";
import type { RegistryProps } from "../client/Registry";

const props: RegistryProps = {
  providers: [{ id: 1, name: "<script>Provider</script>", connection: null }],
  models: [{
    id: 2,
    name: "<img src=x onerror=alert(1)>",
    provider_model_id: "exact-model-v2",
    llm_provider_id: 1,
    is_temperature_supported: true,
  }],
  busy: false,
  onSaveProvider: async () => {},
  onSaveModel: async () => {},
};

test("registry renders accessible model and provider forms and escaped shared records", () => {
  const html = renderToStaticMarkup(<Registry {...props} />);
  assert.match(html, /aria-label="Registry records"/);
  assert.match(html, /aria-pressed="true"[^>]*aria-controls="registry-models"/);
  assert.match(html, /id="registry-provider-name"[^>]*name="name"/);
  assert.match(html, /id="registry-provider-adapter"[^>]*name="api_adapter"/);
  assert.match(html, /id="registry-model-name"[^>]*name="name"/);
  assert.match(html, /id="registry-provider-model-id"[^>]*name="provider_model_id"/);
  assert.match(html, /id="registry-model-provider"[^>]*name="llm_provider_id"/);
  assert.match(html, /id="registry-model-temperature"[^>]*name="is_temperature_supported"/);
  assert.match(html, /exact-model-v2/);
  assert.match(html, /&lt;script&gt;Provider&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!html.includes("<script>Provider"));
  assert.ok(!html.includes("<img src=x"));
  assert.match(html, /aria-label="Edit provider &lt;script&gt;Provider&lt;\/script&gt;"/);
  assert.match(html, /aria-label="Edit model &lt;img src=x onerror=alert\(1\)&gt;"/);
});

test("registry search and temperature support are visible without exposing connection keys", () => {
  const html = renderToStaticMarkup(<Registry {...props} providers={[{
    ...props.providers[0],
    api_adapter: "openai_compatible",
    api_base_url: "https://api.groq.com/openai/v1",
    connection: { adapter: "openai", hasKey: true, last4: "KEY4" },
  }]} />);
  assert.match(html, /for="registry-search">Search registry/);
  assert.match(html, /type="search"/);
  assert.match(html, /Exact ID from your provider/);
  assert.match(html, />Supported</);
  assert.match(html, /Configure API credentials separately in Connections/);
  assert.match(html, /OpenAI-compatible Chat Completions/);
  assert.match(html, /https:\/\/api\.groq\.com\/openai\/v1/);
  assert.ok(!html.includes("KEY4"));
  assert.ok(!html.includes('type="password"'));
});

test("empty registry enables provider registration and disables model creation until a provider exists", () => {
  const html = renderToStaticMarkup(<Registry {...props} providers={[]} models={[]} />);
  assert.match(html, /No providers registered/);
  assert.match(html, /No models registered/);
  assert.match(html, /Register a provider first/);
  assert.match(html, /id="registry-model-provider"[^>]*disabled=""/);
  assert.match(html, /type="submit"[^>]*disabled="">Add model/);
  assert.match(html, /type="submit">Add provider/);
});

test("busy registry prevents record changes while retaining existing catalog details", () => {
  const html = renderToStaticMarkup(<Registry {...props} busy />);
  assert.match(html, /id="registry-model-name"[^>]*disabled=""/);
  assert.match(html, /id="registry-provider-name"[^>]*disabled=""/);
  assert.match(html, /disabled=""[^>]*aria-label="Edit model/);
  assert.match(html, /disabled=""[^>]*aria-label="Edit provider/);
  assert.match(html, /exact-model-v2/);
});
