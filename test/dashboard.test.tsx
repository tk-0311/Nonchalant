import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import App from "../client/App";
import {
  AccessView,
  AuthView,
  Connections,
  JobResult,
  Jobs,
  Playground,
} from "../client/components";
import type { Identity, JobDetail, Model, Provider } from "../client/types";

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
  assert.ok(!html.includes("undefined"));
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

test("playground remains disabled until a model and configured connection are selected", () => {
  const html = renderToStaticMarkup(
    <Playground
      providers={providers}
      models={models}
      busy={false}
      onGenerate={async () => {}}
    />,
  );
  assert.match(html, /Caption model/);
  assert.match(html, /disabled=""[^>]*>Run test/);
  assert.match(html, /maxLength="12000"/);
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
