import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import App from "../client/App";
import {
  AccessView,
  AuthView,
  ConfigurationView,
  Connections,
  JobResult,
  Jobs,
} from "../client/components";
import type { Identity, JobDetail, Model, Provider } from "../client/types";
import {
  configurationErrorText,
  defaultAdapterForProvider,
  parsePublicConfig,
} from "../client/types";

const identity: Identity = {
  user: {
    id: "11111111-1111-4111-8111-111111111111",
    email: "owner@example.test",
  },
  admin: false,
  setupRequired: true,
};
const providers: Provider[] = [
  {
    id: 1,
    name: "<script>private attack</script>",
    api_adapter: "openai",
    api_base_url: null,
    connection: { adapter: "openai", hasKey: true, last4: "abcd" },
  },
];
const models: Model[] = [
  {
    id: 2,
    name: "Caption model",
    provider_model_id: "provider-id",
    llm_provider_id: 1,
    is_temperature_supported: true,
  },
];
const job: JobDetail = {
  jobId: "job-1",
  kind: "test",
  status: "failed",
  createdAt: "2026-12-01T12:00:00Z",
  progress: {
    total: 1,
    completed: 0,
    failed: 1,
    completedSteps: 0,
    totalSteps: 1,
  },
  tasks: [
    {
      imageId: null,
      status: "failed",
      completedSteps: 0,
      totalSteps: 1,
      captionIds: [],
      error: "Provider unavailable",
    },
  ],
  output: "<img src=x onerror=alert(1)>",
};

test("the Next.js client dashboard renders its initial shell without browser globals", () => {
  const html = renderToStaticMarkup(<App />);
  assert.match(html, /Nonchalant/);
  assert.match(html, /Prompt chains/);
  assert.ok(!html.includes("Playground"));
  assert.ok(!html.includes("undefined"));
});

test("hosted setup shows actual missing and invalid settings with Vercel guidance", () => {
  const html = renderToStaticMarkup(<ConfigurationView
    mode="vercel"
    missingSettings={["NONCHALANT_ENCRYPTION_KEY"]}
    invalidSettings={["SUPABASE_URL"]}
    onRetry={() => {}}
  />);
  assert.match(html, /Missing settings/);
  assert.match(html, /NONCHALANT_ENCRYPTION_KEY/);
  assert.match(html, /Invalid settings/);
  assert.match(html, /SUPABASE_URL/);
  assert.match(html, /Vercel environment settings/);
  assert.match(html, /redeploy/);
  assert.ok(!html.includes("SUPABASE_PUBLISHABLE_KEY"));
  assert.ok(!html.includes("UPSTASH_REDIS"));
  assert.ok(!html.includes(".env.local"));
});

test("local setup retains default Supabase names and restart guidance", () => {
  const html = renderToStaticMarkup(<ConfigurationView onRetry={() => {}} />);
  assert.match(html, /SUPABASE_URL/);
  assert.match(html, /SUPABASE_PUBLISHABLE_KEY/);
  assert.match(html, /\.env\.local/);
  assert.match(html, /restart/);
  assert.ok(!html.includes("Vercel"));
  assert.ok(!html.includes("UPSTASH_REDIS"));
});

test("configuration errors retain safe server text instead of reporting a network failure", () => {
  const detail = configurationErrorText({ error: "Nonchalant needs its encryption setting." });
  const html = renderToStaticMarkup(<ConfigurationView
    mode="vercel" error={detail} missingSettings={[]} invalidSettings={[]}
    onRetry={() => {}}
  />);
  assert.match(html, /Nonchalant needs its encryption setting\./);
  assert.ok(!html.includes("could not reach"));
  assert.ok(!html.includes("Start Nonchalant"));
  const network = renderToStaticMarkup(<ConfigurationView unreachable onRetry={() => {}} />);
  assert.match(network, /configuration request could not reach the server/);
  assert.ok(!network.includes("SUPABASE_URL"));
});

test("configuration diagnostics accept legacy responses and discard values masquerading as setting names", () => {
  const legacy = {
    configured: true,
    supabaseUrl: "https://example.supabase.co",
    supabasePublishableKey: "sb_publishable_test",
    mode: "local",
  };
  assert.deepEqual(parsePublicConfig(legacy), legacy);
  const settings = parsePublicConfig({
    ...legacy,
    mode: "vercel",
    backendReady: false,
    storage: "supabase",
    missingSettings: ["NONCHALANT_ENCRYPTION_KEY", "NONCHALANT_ENCRYPTION_KEY", { value: "private-value" }, "API_KEY=private-value"],
    invalidSettings: ["SUPABASE_URL", 42],
    unrelated: { private: "private-value" },
  });
  assert.equal(settings.backendReady, false);
  assert.equal(settings.storage, "supabase");
  assert.deepEqual(settings.missingSettings, ["NONCHALANT_ENCRYPTION_KEY"]);
  assert.deepEqual(settings.invalidSettings, ["SUPABASE_URL"]);
  assert.ok(!JSON.stringify(settings).includes("private-value"));
  assert.equal(configurationErrorText({ error: { value: "private-value" } }), "");
  assert.equal(configurationErrorText("x".repeat(1000)).length, 600);
  assert.throws(() => parsePublicConfig({ configured: true }), /unexpected configuration response/);
});

test("React sign-in and admin setup retain usable forms and account identification", () => {
  const auth = renderToStaticMarkup(
    <AuthView
      busy={false}
      error=""
      onPasswordSignIn={async () => {}}
      onGoogleSignIn={async () => {}}
    />,
  );
  assert.match(auth, /type="password"/);
  assert.match(auth, /Continue with Google/);
  assert.match(auth, /autoComplete="current-password"/);
  const setup = renderToStaticMarkup(
    <AccessView identity={identity} onRetry={() => {}} onToast={() => {}} />,
  );
  assert.match(setup, /superadmin access/);
  assert.match(setup, /11111111-1111-4111-8111-111111111111/);
});

test("provider connection rendering escapes names and offers an empty password input", () => {
  const html = renderToStaticMarkup(
    <Connections providers={providers} busy={false} onSave={async () => {}} />,
  );
  assert.ok(!html.includes("<script>private attack</script>"));
  assert.match(html, /&lt;script&gt;private attack&lt;\/script&gt;/);
  assert.match(html, /type="password"/);
  assert.match(html, /id="api-key"[^>]*value=""/);
  assert.match(html, /abcd/);
  assert.match(html, /Save connection/);
});

test("registry format defaults recognize names without overriding saved registry settings", () => {
  const provider = (name: string): Provider => ({ id: 1, name, connection: null });
  assert.equal(defaultAdapterForProvider(provider("OpenAI")), "openai");
  assert.equal(defaultAdapterForProvider(provider("Anthropic")), "anthropic");
  assert.equal(defaultAdapterForProvider(provider("Google (Gemini)")), "gemini");
  assert.equal(defaultAdapterForProvider(provider("xAI / Grok")), "xai");
  assert.equal(defaultAdapterForProvider(provider("Custom OpenAI Proxy")), "");
  assert.equal(defaultAdapterForProvider(undefined), "");
  assert.equal(defaultAdapterForProvider({
    ...provider("OpenAI"),
    api_adapter: "openai_compatible",
    api_base_url: "https://example.test/v1",
    connection: { adapter: "openai", hasKey: true },
  }), "openai_compatible");
  assert.equal(defaultAdapterForProvider({ ...provider("OpenAI"), api_adapter: null }), "");
});

test("Connections updates credentials while API settings are managed in Model Registry", () => {
  const html = renderToStaticMarkup(<Connections providers={[{
    id: 1, name: "Groq", api_adapter: "openai_compatible", api_base_url: "https://api.groq.com/openai/v1",
    connection: { adapter: "openai_compatible", hasKey: true, needsKeyUpdate: true, last4: "ABCD" },
  }]} busy={false} onSave={async () => {}} onRegistry={() => {}} />);
  assert.equal((html.match(/<select\b/g) || []).length, 1);
  assert.ok(!html.includes('id="adapter"'));
  assert.ok(!html.includes('type="url"'));
  assert.match(html, /API settings are managed in/);
  assert.match(html, /type="button"[^>]*>Model Registry</);
  assert.match(html, /OpenAI-compatible Chat Completions/);
  assert.match(html, /https:\/\/api\.groq\.com\/openai\/v1/);
  assert.match(html, /Key update needed/);
  assert.match(html, /id="api-key"[^>]*type="password"/);
});

test("job rendering escapes output and keeps explicit retry and progress controls", () => {
  const history = renderToStaticMarkup(
    <Jobs jobs={[job]} busy={false} onSelect={() => {}} />,
  );
  assert.match(history, /Generation history/);
  assert.match(history, /Failed/);
  const result = renderToStaticMarkup(
    <JobResult
      jobId={job.jobId}
      job={job}
      busy={false}
      paused={false}
      pollMessage=""
      retryError=""
      resultRef={{ current: null }}
      onResume={() => {}}
      onRetry={() => {}}
    />,
  );
  assert.ok(!result.includes("<img src=x"));
  assert.match(result, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(result, /Retry failed work/);
  assert.match(result, /aria-label="Job progress"/);
});

test("standalone run history shows revision and escaped per-step traces with measured usage", () => {
  const chainJob: JobDetail = {
    ...job, kind: "chain", chain: { id: "chain-1", name: "My <chain>", revision: 4 },
    tasks: [{ ...job.tasks[0], steps: [{
      stepId: "step-1", name: "Write <ideas>", modelId: 2, modelName: "Writer", providerName: "OpenAI",
      status: "failed", systemPrompt: "<system>", userPrompt: "Use input", output: "<script>unsafe</script>",
      error: "Invalid JSON output", startedAt: "2026-12-01T12:00:00Z", completedAt: "2026-12-01T12:00:01Z",
      durationMs: 1000, usage: { inputTokens: 20, outputTokens: 10 },
    }] }],
  };
  const history = renderToStaticMarkup(<Jobs jobs={[chainJob]} busy={false} onSelect={() => {}} />);
  assert.match(history, /My &lt;chain&gt;/);
  assert.match(history, /Revision 4/);
  const html = renderToStaticMarkup(<JobResult jobId={chainJob.jobId} job={chainJob} busy={false}
    paused={false} pollMessage="" retryError="" resultRef={{ current: null }} onResume={() => {}} onRetry={() => {}} />);
  assert.match(html, /Step execution history/);
  assert.match(html, /Step 1: Write &lt;ideas&gt;/);
  assert.match(html, /1000 ms/);
  assert.match(html, /Input tokens/);
  assert.match(html, /20/);
  assert.match(html, /Invalid JSON output/);
  assert.match(html, /&lt;script&gt;unsafe&lt;\/script&gt;/);
  assert.ok(!html.includes("<script>"));
  assert.match(html, /Rendered system prompt/);
});
