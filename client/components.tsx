import { useEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import {
  ADAPTERS,
  TERMINAL,
  configurationErrorText,
  configurationSettingNames,
  defaultAdapterForProvider,
  isCancelled,
  outputText,
  pretty,
  safeMessage,
} from "./types";
import type {
  Adapter,
  GenerationInput,
  Identity,
  JobDetail,
  JobStatus,
  JobSummary,
  KeyInput,
  Model,
  Provider,
  PublicConfig,
} from "./types";

export function InlineError({ text }: { text: string }) {
  return text ? (
    <p className="inline-error" role="alert">
      {text}
    </p>
  ) : null;
}

export function StatusPill({ status }: { status: JobStatus }) {
  return <span className={`status-pill ${status}`}>{pretty(status)}</span>;
}

export function ConfigurationView({
  unreachable = false,
  error = "",
  mode = "local",
  missingSettings,
  invalidSettings,
  onRetry,
}: {
  unreachable?: boolean;
  error?: string;
  mode?: PublicConfig["mode"];
  missingSettings?: string[];
  invalidSettings?: string[];
  onRetry: () => void;
}) {
  const message = configurationErrorText(error);
  const missing = configurationSettingNames(
    missingSettings === undefined && invalidSettings === undefined && !unreachable && !message
      ? ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY"]
      : missingSettings,
  );
  const invalid = configurationSettingNames(invalidSettings);
  return (
    <section className="setup-view">
      <div className="setup-icon" aria-hidden="true">
        ◈
      </div>
      <span className="eyebrow">A QUICK SETUP</span>
      <h1>Connect your workspace.</h1>
      <p>
        {message || (unreachable
          ? "The configuration request could not reach the server."
          : "Complete the workspace settings below before signing in.")}
      </p>
      <p>
        {mode === "vercel" ? (
          "Add or correct these settings in the project's Vercel environment settings, then redeploy and check configuration again."
        ) : (
          <>
            Add or correct the settings in <code>.env.local</code>, then restart
            Nonchalant and check configuration again.
          </>
        )}
      </p>
      {missing.length > 0 && (
        <>
          <p className="muted">Missing settings</p>
          <div className="code-card"><code>{missing.map((name, index) => (
            <span key={name}>{index > 0 && <br />}{name}</span>
          ))}</code></div>
        </>
      )}
      {invalid.length > 0 && (
        <>
          <p className="muted">Invalid settings</p>
          <div className="code-card"><code>{invalid.map((name, index) => (
            <span key={name}>{index > 0 && <br />}{name}</span>
          ))}</code></div>
        </>
      )}
      <p className="muted">
        {[...missing, ...invalid].some((name) =>
          name === "SUPABASE_URL" || name === "SUPABASE_PUBLISHABLE_KEY",
        ) && "Use the project URL and public client key. "}
        Provider API keys are added after you sign in.
      </p>
      <button className="button primary" type="button" onClick={onRetry}>
        Check configuration
      </button>
    </section>
  );
}

export function AuthView({
  busy,
  error,
  onPasswordSignIn,
  onGoogleSignIn,
}: {
  busy: boolean;
  error: string;
  onPasswordSignIn: (
    email: string,
    password: string,
    onAuthenticated: () => void,
  ) => Promise<void>;
  onGoogleSignIn: () => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [localError, setLocalError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setLocalError("");
    try {
      await onPasswordSignIn(email.trim(), password, () => setPassword(""));
      setPassword("");
    } catch (failure) {
      if (!isCancelled(failure)) setLocalError(safeMessage(failure));
    }
  }
  async function google() {
    setLocalError("");
    try {
      await onGoogleSignIn();
    } catch (failure) {
      if (!isCancelled(failure)) setLocalError(safeMessage(failure));
    }
  }
  return (
    <section className="auth-layout">
      <div className="auth-intro">
        <span className="eyebrow">THE ENGINE BEHIND THE IDEAS</span>
        <h1>
          A little less setup.
          <br />A little more creation.
        </h1>
        <p>
          Connect your model providers, test a prompt,
          <br className="desktop-only" /> and keep an eye on every generation.
        </p>
        <div className="auth-art" aria-hidden="true">
          <div className="art-label">ONE WORKSPACE. YOUR PROVIDERS.</div>
          <div className="art-row">
            <span>◈</span>
            <div>
              <b>Provider connection</b>
              <small>Credentials stay on the server</small>
            </div>
            <span className="art-check">✓</span>
          </div>
          <div className="art-row second">
            <span>✧</span>
            <div>
              <b>Your next great caption</b>
              <small>Ready when you are</small>
            </div>
          </div>
        </div>
      </div>
      <article className="panel auth-card">
        <span className="eyebrow">WELCOME TO NONCHALANT</span>
        <h2>Sign in to your workspace</h2>
        <p>Use your existing Chucklesome account.</p>
        <form
          onSubmit={(event) => {
            void submit(event);
          }}
        >
          <label htmlFor="email">Email address</label>
          <input
            id="email"
            type="email"
            autoComplete="username"
            placeholder="you@example.com"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
            disabled={busy}
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            placeholder="Your password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            disabled={busy}
          />
          <InlineError text={localError || error} />
          <button
            className="button primary full"
            type="submit"
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        <div className="or-divider">
          <span>or</span>
        </div>
        <button
          className="button secondary full"
          type="button"
          disabled={busy}
          onClick={() => {
            void google();
          }}
        >
          <span className="google-symbol" aria-hidden="true">
            G
          </span>{" "}
          Continue with Google
        </button>
        <p className="auth-footnote">
          Your backend administrator controls workspace access.
        </p>
      </article>
    </section>
  );
}

export function AccessView({
  identity,
  onRetry,
  onToast,
}: {
  identity: Identity;
  onRetry: () => void;
  onToast: (text: string) => void;
}) {
  const accountRef = useRef<HTMLInputElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(identity.user.id);
      onToast("Account ID copied.");
    } catch {
      accountRef.current?.select();
      onToast("Select and copy your account ID.");
    }
  }
  return (
    <section className="setup-view">
      <div className="setup-icon" aria-hidden="true">
        ◈
      </div>
      <span className="eyebrow">YOU’RE SIGNED IN</span>
      <h1>
        {identity.setupRequired
          ? "Enable workspace access."
          : "Workspace access required."}
      </h1>
      <p>
        {identity.setupRequired
          ? "Ask your workspace administrator to enable superadmin access for your account."
          : "Your account needs superadmin access to manage provider connections."}
      </p>
      <label htmlFor="account-id">Your account ID</label>
      <div className="copy-field">
        <input
          ref={accountRef}
          id="account-id"
          value={identity.user.id}
          readOnly
        />
        <button
          type="button"
          className="button secondary"
          onClick={() => {
            void copy();
          }}
        >
          Copy
        </button>
      </div>
      <p className="muted">
        Workspace administrators control access. After access is granted,
        choose Check access below.
      </p>
      <button className="button primary" type="button" onClick={onRetry}>
        Check access
      </button>
    </section>
  );
}

export function Connections({
  providers,
  busy,
  saving = false,
  onSave,
  onRegistry,
}: {
  providers: Provider[];
  busy: boolean;
  saving?: boolean;
  onRegistry?: () => void;
  onSave: (
    providerId: number,
    input: KeyInput,
    onConfirmed: () => void,
  ) => Promise<void>;
}) {
  const [providerId, setProviderId] = useState("");
  const [adapter, setAdapter] = useState<Adapter | "">("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const keyRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const selected = providers.find(
    (provider) => String(provider.id) === providerId,
  );
  useEffect(() => {
    if (
      providerId &&
      !providers.some((provider) => String(provider.id) === providerId)
    ) {
      setProviderId("");
      setApiKey("");
      setError("");
    }
  }, [providers, providerId]);
  function choose(value: string, focus = false) {
    const provider = providers.find((item) => String(item.id) === value);
    setProviderId(value);
    setAdapter(defaultAdapterForProvider(provider));
    setBaseUrl(provider?.connection?.baseUrl ?? "");
    setApiKey("");
    setError("");
    if (focus) {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      keyRef.current?.focus({ preventScroll: true });
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !selected || !adapter || !apiKey.trim()) return;
    setError("");
    try {
      await onSave(
        selected.id,
        {
          adapter,
          apiKey: apiKey.trim(),
          ...(adapter === "openai_compatible"
            ? { baseUrl: baseUrl.trim() }
            : {}),
        },
        () => setApiKey(""),
      );
      setApiKey("");
    } catch (failure) {
      if (!isCancelled(failure)) setError(safeMessage(failure));
    }
  }
  return (
    <div className="connection-layout">
      <article className="panel form-panel">
        <div className="panel-heading">
          <span className="section-icon" aria-hidden="true">
            ◈
          </span>
          <div>
            <h2>Configure a connection</h2>
            <p>Add or replace a provider’s API key.</p>
          </div>
        </div>
        <form
          ref={formRef}
          onSubmit={(event) => {
            void submit(event);
          }}
        >
          <label htmlFor="provider">Provider</label>
          <div className="select-wrap">
            <select
              id="provider"
              value={providerId}
              onChange={(event) => choose(event.target.value)}
              required
              disabled={busy}
            >
              <option value="">
                {providers.length
                  ? "Choose a provider"
                  : "Register a provider in Model Registry"}
              </option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
          </div>
          <label htmlFor="adapter">API format</label>
          <div className="select-wrap">
            <select
              id="adapter"
              value={adapter}
              onChange={(event) => setAdapter(event.target.value as Adapter)}
              disabled={busy || !selected}
              aria-describedby="api-format-help"
              required
            >
              <option value="">Choose an API format</option>
              {(Object.entries(ADAPTERS) as [Adapter, string][]).map(
                ([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ),
              )}
            </select>
          </div>
          <p id="api-format-help" className="field-help">
            Recognized providers select their format automatically. Choose a format for custom providers or to override the default.
          </p>
          {adapter === "openai_compatible" && (
            <div>
              <label htmlFor="base-url">API base URL</label>
              <input
                id="base-url"
                type="url"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="https://your-provider.example/v1"
                spellCheck={false}
                required
                disabled={busy}
              />
              <p className="field-help">
                Custom hosts must be allowed in the backend configuration.
              </p>
            </div>
          )}
          <div className="label-row">
            <label htmlFor="api-key">API key</label>
            {selected?.connection?.hasKey && (
              <span className="subtle-label">Replaces the saved key</span>
            )}
          </div>
          <input
            ref={keyRef}
            id="api-key"
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder="Enter your provider API key"
            disabled={busy}
            required
          />
          <p className="field-help">
            The key is encrypted before it is saved in Supabase and is never returned to this
            page.
          </p>
          <InlineError text={error} />
          <div className="form-footer">
            <span className="privacy-note">
              <span aria-hidden="true">◇</span> Server-side credentials
            </span>
            <button
              className="button primary"
              type="submit"
              disabled={busy || !selected || !adapter}
              aria-busy={saving}
            >
              {saving ? "Saving…" : "Save connection"}
            </button>
          </div>
        </form>
      </article>
      <div className="connections-column">
        <div className="section-topline">
          <h2>Registered providers</h2>
          <span className="count-badge">{providers.length}</span>
        </div>
        <div className="provider-list">
          {providers.map((provider) => (
            <article key={provider.id} className="provider-card">
              <span className="provider-icon" aria-hidden="true">
                {provider.name[0]?.toUpperCase() || "P"}
              </span>
              <div className="provider-info">
                <h3>{provider.name}</h3>
                <span
                  className={`key-status ${provider.connection?.hasKey ? "configured" : ""}`}
                >
                  {provider.connection?.hasKey
                    ? "Key configured"
                    : "Needs a connection"}
                </span>
                {provider.connection?.hasKey ? (
                  <>
                    <p>{ADAPTERS[provider.connection.adapter]}</p>
                    {provider.connection.last4 && (
                      <p className="safe-key">
                        •••• {provider.connection.last4}
                      </p>
                    )}
                  </>
                ) : (
                  <p>Add credentials to run its models.</p>
                )}
              </div>
              <button
                className="button secondary configure-provider"
                type="button"
                disabled={busy}
                aria-label={`${provider.connection?.hasKey ? "Update key" : "Configure"} for ${provider.name}`}
                onClick={() => choose(String(provider.id), true)}
              >
                {provider.connection?.hasKey ? "Update key" : "Configure"}
              </button>
            </article>
          ))}
        </div>
        {!providers.length && (
          <div className="panel empty-state">
            <span aria-hidden="true">◈</span>
            <h3>No providers registered</h3>
            <p>
              Add a provider in Model Registry to configure its connection here.
            </p>
          </div>
        )}
        <div className="helper-note">
          <span aria-hidden="true">ⓘ</span>
          <p>
            Manage provider names and model IDs in{" "}
            {onRegistry ? <button className="table-action" type="button" disabled={busy} onClick={onRegistry}>
              Model Registry
            </button> : "Model Registry"}
            . Configure their credentials here.
          </p>
        </div>
      </div>
    </div>
  );
}

export function Playground({
  models,
  providers,
  busy,
  submitting = false,
  onGenerate,
}: {
  models: Model[];
  providers: Provider[];
  busy: boolean;
  submitting?: boolean;
  onGenerate: (input: GenerationInput, idempotencyKey: string) => Promise<void>;
}) {
  const [modelId, setModelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [temperature, setTemperature] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<{ key: string; serialized: string } | null>(null);
  const model = models.find((item) => String(item.id) === modelId);
  const provider = providers.find((item) => item.id === model?.llm_provider_id);
  useEffect(() => {
    if (modelId && !models.some((item) => String(item.id) === modelId)) {
      setModelId("");
      pending.current = null;
    }
  }, [models, modelId]);
  function changed() {
    pending.current = null;
    setError("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !model || !provider?.connection?.hasKey || !prompt.trim())
      return;
    const input: GenerationInput = {
      modelId: model.id,
      prompt: prompt.trim(),
      ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
      ...(model.is_temperature_supported && temperature !== ""
        ? { temperature: Number(temperature) }
        : {}),
    };
    const serialized = JSON.stringify(input);
    if (!pending.current || pending.current.serialized !== serialized)
      pending.current = { key: crypto.randomUUID(), serialized };
    setError("");
    try {
      await onGenerate(input, pending.current.key);
      pending.current = null;
    } catch (failure) {
      if (!isCancelled(failure))
        setError(
          `${safeMessage(failure)} Retrying the same prompt will reuse this submission.`,
        );
    }
  }
  return (
    <div className="playground-layout">
      <article className="panel form-panel">
        <div className="panel-heading">
          <span className="section-icon" aria-hidden="true">
            ✧
          </span>
          <div>
            <h2>Try a generation</h2>
            <p>A small text request to check your connection.</p>
          </div>
        </div>
        <form
          onSubmit={(event) => {
            void submit(event);
          }}
        >
          <label htmlFor="model">Model</label>
          <div className="select-wrap">
            <select
              id="model"
              value={modelId}
              onChange={(event) => {
                changed();
                setModelId(event.target.value);
              }}
              required
              disabled={busy}
            >
              <option value="">
                {models.length
                  ? "Choose a model"
                  : "Register a model in Model Registry"}
              </option>
              {models.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} ·{" "}
                  {providers.find((entry) => entry.id === item.llm_provider_id)
                    ?.name ?? `Provider ${item.llm_provider_id}`}
                </option>
              ))}
            </select>
          </div>
          <p className="field-help">
            {!model
              ? "Choose a registered model to get started."
              : provider?.connection?.hasKey
                ? `${model.provider_model_id} · Provider key configured`
                : "Configure this provider’s connection before running a test."}
          </p>
          <label htmlFor="prompt">Prompt</label>
          <textarea
            id="prompt"
            rows={5}
            maxLength={12000}
            placeholder="Write a short caption about a cat judging my life choices."
            value={prompt}
            onChange={(event) => {
              changed();
              setPrompt(event.target.value);
            }}
            required
            disabled={busy}
          />
          <details className="advanced-fields">
            <summary>Additional settings</summary>
            <label htmlFor="system-prompt">
              System prompt <span className="optional">optional</span>
            </label>
            <textarea
              id="system-prompt"
              rows={3}
              maxLength={12000}
              placeholder="Instructions for how the model should respond."
              value={systemPrompt}
              onChange={(event) => {
                changed();
                setSystemPrompt(event.target.value);
              }}
              disabled={busy}
            />
            {model?.is_temperature_supported && (
              <div>
                <label htmlFor="temperature">
                  Temperature <span className="optional">optional</span>
                </label>
                <input
                  id="temperature"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  placeholder="Provider default"
                  value={temperature}
                  onChange={(event) => {
                    changed();
                    setTemperature(event.target.value);
                  }}
                  disabled={busy}
                />
                <p className="field-help">
                  Lower values favor consistency; higher values favor variety.
                </p>
              </div>
            )}
          </details>
          <InlineError text={error} />
          <div className="form-footer">
            <span className="field-help">
              Sends a real request to your provider.
            </span>
            <button
              className="button primary"
              type="submit"
              disabled={busy || !model || !provider?.connection?.hasKey}
              aria-busy={submitting}
            >
              {submitting ? "Submitting…" : "Run test"}
            </button>
          </div>
        </form>
      </article>
      <aside className="playground-note">
        <span className="eyebrow">A GOOD PLACE TO START</span>
        <h2>
          Make sure the
          <br />
          connection clicks.
        </h2>
        <p>
          Pick a model, send a short prompt, and inspect its response below.
          Your requests are saved as jobs so you can follow their progress.
        </p>
        <div className="note-divider" />
        <h3>Using this with Chucklesome?</h3>
        <p>
          This workspace also shows caption jobs submitted to the backend by
          Chucklesome.
        </p>
      </aside>
    </div>
  );
}

export function Jobs({
  jobs,
  busy,
  onSelect,
}: {
  jobs: JobSummary[];
  busy: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      <div className="stat-grid">
        <div className="stat-card">
          <span>Total jobs</span>
          <strong>{jobs.length}</strong>
        </div>
        <div className="stat-card">
          <span>In progress</span>
          <strong>
            {jobs.filter((job) => !TERMINAL.has(job.status)).length}
          </strong>
        </div>
        <div className="stat-card">
          <span>Completed</span>
          <strong>
            {jobs.filter((job) => job.status === "completed").length}
          </strong>
        </div>
      </div>
      <article className="panel jobs-panel">
        <div className="registry-heading">
          <div>
            <h2>Generation history</h2>
            <p>Your recent test and caption jobs.</p>
          </div>
          <span className="subtle-label">Your account’s jobs</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Job ID</th>
                <th>Type</th>
                <th>Status</th>
                <th>Progress</th>
                <th>Created</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => {
                const date = new Date(job.createdAt);
                return (
                  <tr key={job.jobId}>
                    <td className="id-cell" title={job.jobId}>
                      {job.jobId.slice(0, 8)}
                    </td>
                    <td>{job.kind === "caption" ? "Caption" : "Text test"}</td>
                    <td>
                      <StatusPill status={job.status} />
                    </td>
                    <td>
                      {job.progress.completedSteps} / {job.progress.totalSteps}{" "}
                      steps
                    </td>
                    <td>
                      {Number.isNaN(date.getTime())
                        ? "—"
                        : date.toLocaleString(undefined, {
                            month: "short",
                            day: "numeric",
                            hour: "numeric",
                            minute: "2-digit",
                          })}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="table-action view-job"
                        disabled={busy}
                        aria-label={`View job ${job.jobId}`}
                        onClick={() => onSelect(job.jobId)}
                      >
                        View
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!jobs.length && (
          <div className="empty-state">
            <span aria-hidden="true">▤</span>
            <h3>No jobs yet</h3>
            <p>Run a test in the playground to create your first job.</p>
          </div>
        )}
      </article>
    </>
  );
}

export function JobResult({
  jobId,
  job,
  busy,
  retrying = false,
  paused,
  pollMessage,
  retryError,
  resultRef,
  onResume,
  onRetry,
}: {
  jobId: string;
  job: JobDetail | null;
  busy: boolean;
  retrying?: boolean;
  paused: boolean;
  pollMessage: string;
  retryError: string;
  resultRef: RefObject<HTMLElement | null>;
  onResume: () => void;
  onRetry: () => void;
}) {
  const status = job?.status ?? "queued";
  const done = TERMINAL.has(status);
  const output = job
    ? outputText(job.output) ||
      job.tasks
        .map((task) => outputText(task.output))
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 50000)
    : "";
  const error =
    retryError ||
    job?.error ||
    job?.tasks
      .map((task) => task.error)
      .filter(Boolean)
      .join(" ")
      .slice(0, 1200) ||
    "";
  return (
    <article ref={resultRef} className="panel result-panel">
      <div className="result-heading">
        <div>
          <span className="eyebrow">GENERATION DETAILS</span>
          <h2>
            Job response <StatusPill status={status} />
          </h2>
          <code>{jobId}</code>
        </div>
        <div className="result-actions">
          {paused && !done && (
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={onResume}
            >
              Resume updates
            </button>
          )}
          {["failed", "partially_completed"].includes(status) && (
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={onRetry}
            >
              {retrying ? "Retrying…" : "Retry failed work"}
            </button>
          )}
        </div>
      </div>
      {pollMessage && (
        <p className="field-help" role="status">
          {pollMessage}
        </p>
      )}
      <div className="job-progress">
        <div>
          <span>
            {status === "completed"
              ? "Generation complete"
              : status === "failed"
                ? "Generation stopped"
                : status === "partially_completed"
                  ? "Some work needs attention"
                  : status === "running"
                    ? "Generating your response"
                    : "Waiting for the next step"}
          </span>
          <span>
            {job?.progress.completedSteps ?? 0} /{" "}
            {job?.progress.totalSteps ?? 0} steps
          </span>
        </div>
        <progress
          max={job?.progress.totalSteps || 1}
          value={job?.progress.completedSteps ?? 0}
          aria-label="Job progress"
        />
      </div>
      <InlineError text={error} />
      {job && job.tasks.length > 1 && (
        <div className="task-results">
          {job.tasks.map((task, index) => (
            <div className="task-result" key={`${task.imageId}-${index}`}>
              <div className="task-result-heading">
                <code>{task.imageId || "Text generation"}</code>
                <StatusPill status={task.status} />
              </div>
              <p>
                {task.completedSteps} of {task.totalSteps} steps completed
              </p>
            </div>
          ))}
        </div>
      )}
      {output ? (
        <div className="output-wrap">
          <div className="output-label">OUTPUT</div>
          <pre>{output}</pre>
        </div>
      ) : (
        !done && (
          <div className="waiting-output">
            <span className="waiting-mark" aria-hidden="true">
              ✧
            </span>
            <p>The response will appear here as the job progresses.</p>
          </div>
        )
      )}
    </article>
  );
}
