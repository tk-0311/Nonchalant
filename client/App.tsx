"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ApiError, createApiRequest } from "./api";
import { Registry } from "./Registry";
import { PromptChains } from "./PromptChains";
import {
  AccessView,
  AuthView,
  ConfigurationView,
  Connections,
  InlineError,
  JobResult,
  Jobs,
} from "./components";
import {
  ADAPTERS,
  TERMINAL,
  configurationErrorText,
  isCancelled,
  parsePublicConfig,
  safeMessage,
} from "./types";
import type {
  CatalogResponse,
  ChainDefinition,
  ChainInput,
  ChainRunInput,
  ChainPreview,
  Identity,
  JobDetail,
  JobSummary,
  KeyInput,
  KeyResponse,
  Model,
  ModelInput,
  Provider,
  ProviderInput,
  PublicConfig,
  SavedModelResponse,
  SavedProviderResponse,
  View,
} from "./types";

type Operation = "refresh" | "save" | "registry" | "chain-save" | "chain-preview" | "generate" | "retry" | "signout";
const TITLES: Record<View, [string, string]> = {
  connections: [
    "Provider connections",
    "The credentials behind your models, all in one place.",
  ],
  registry: [
    "Model registry",
    "Register providers and models, then use them across your workspace.",
  ],
  chains: [
    "Prompt chains",
    "Build reusable steps, preview your inputs and inspect every run.",
  ],
  jobs: [
    "Generation jobs",
    "Follow every request, from the first step to the final response.",
  ],
};
const VIEW_LABELS: Record<View, string> = {
  connections: "Connections", registry: "Model registry", chains: "Prompt chains", jobs: "Jobs",
};
const VIEW_ICONS: Record<View, string> = {
  connections: "◈", registry: "▦", chains: "⌘", jobs: "▤",
};

export default function App() {
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [configRevision, setConfigRevision] = useState(0);
  const [configUnreachable, setConfigUnreachable] = useState(false);
  const [configError, setConfigError] = useState("");
  const [loading, setLoading] = useState(true);
  const [identity, setIdentityState] = useState<Identity | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [chains, setChains] = useState<ChainDefinition[]>([]);
  const [chainError, setChainError] = useState("");
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [view, setView] = useState<View>("connections");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [toast, setToast] = useState("");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedJob, setSelectedJob] = useState<JobDetail | null>(null);
  const [pollRevision, setPollRevision] = useState(0);
  const [pollPaused, setPollPaused] = useState(false);
  const [pollMessage, setPollMessage] = useState("");
  const [retryError, setRetryError] = useState("");
  const clientRef = useRef<SupabaseClient | null>(null);
  const epochRef = useRef(0);
  const ownerRef = useRef<string | null>(null);
  const identityRef = useRef<Identity | null>(null);
  const authSequence = useRef(0);
  const dataSequence = useRef(0);
  const catalogLoaded = useRef(false);
  const operationSequence = useRef(0);
  const operationRef = useRef<{ name: Operation; token: number } | null>(null);
  const deferredRefresh = useRef(false);
  const resultRef = useRef<HTMLElement | null>(null);

  const api = useMemo(
    () =>
      createApiRequest(
        () => clientRef.current,
        () => epochRef.current,
        () => ownerRef.current,
      ),
    [],
  );
  const setIdentity = useCallback((value: Identity | null) => {
    identityRef.current = value;
    setIdentityState(value);
  }, []);

  const resetWorkspace = useCallback(
    (owner: string | null) => {
      epochRef.current += 1;
      dataSequence.current += 1;
      operationSequence.current += 1;
      ownerRef.current = owner;
      operationRef.current = null;
      catalogLoaded.current = false;
      deferredRefresh.current = false;
      setOperation(null);
      setIdentity(null);
      setProviders([]);
      setModels([]);
      setChains([]);
      setChainError("");
      setJobs([]);
      setSelectedJobId(null);
      setSelectedJob(null);
      setPollRevision((value) => value + 1);
      setPollPaused(false);
      setPollMessage("");
      setRetryError("");
      setWorkspaceError("");
      setToast("");
    },
    [setIdentity],
  );

  const refreshWorkspace = useCallback(async () => {
    const sequence = ++dataSequence.current;
    setWorkspaceError("");
    const [catalog, history, chainCatalog] = await Promise.all([
      api<CatalogResponse>("/api/providers"),
      api<{ jobs: JobSummary[] }>("/api/jobs"),
      api<{ chains: ChainDefinition[] }>("/api/chains").then(
        (data) => ({ data, error: "" }),
        (failure: unknown) => {
          if (isCancelled(failure)) throw failure;
          return { data: null, error: safeMessage(failure) };
        },
      ),
    ]);
    if (sequence !== dataSequence.current)
      throw new DOMException("Workspace request superseded.", "AbortError");
    if (
      !Array.isArray(catalog.providers) ||
      !Array.isArray(catalog.models) ||
      !Array.isArray(history.jobs)
    )
      throw new Error("The backend returned an unexpected workspace response.");
    setProviders(catalog.providers);
    setModels(catalog.models);
    setJobs(history.jobs);
    if (chainCatalog.data && Array.isArray(chainCatalog.data.chains)) {
      setChains(chainCatalog.data.chains);
      setChainError("");
    } else {
      setChainError(chainCatalog.error || "The backend returned an unexpected prompt chain catalog. Use Refresh to try again.");
    }
    catalogLoaded.current = true;
  }, [api]);

  const syncIdentity = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const sequence = ++authSequence.current;
    const { data, error } = await client.auth.getSession();
    if (sequence !== authSequence.current || client !== clientRef.current)
      return;
    const session = error ? null : data.session;
    const owner = session?.user.id ?? null;
    if (ownerRef.current !== owner) resetWorkspace(owner);
    if (!session) {
      setIdentity(null);
      return;
    }
    try {
      const current = await api<Identity>("/api/me", {
        token: session.access_token,
      });
      if (sequence !== authSequence.current) return;
      if (!current.user || current.user.id !== session.user.id)
        throw new Error("The backend returned an unexpected account identity.");
      setIdentity(current);
      if (current.admin && !catalogLoaded.current) {
        if (operationRef.current) deferredRefresh.current = true;
        else await refreshWorkspace();
      }
    } catch (failure) {
      if (isCancelled(failure) || sequence !== authSequence.current) return;
      if (failure instanceof ApiError && failure.status === 401) {
        resetWorkspace(null);
        setAuthError(safeMessage(failure));
      } else if (identityRef.current?.admin)
        setWorkspaceError(safeMessage(failure));
      else {
        setIdentity(null);
        setAuthError(safeMessage(failure));
      }
    }
  }, [api, refreshWorkspace, resetWorkspace, setIdentity]);

  useEffect(() => {
    let active = true;
    let authTimer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    let activeClient: SupabaseClient | null = null;
    const controller = new AbortController();
    const fallbackMode: PublicConfig["mode"] =
      ["localhost", "127.0.0.1", "::1", "[::1]"].includes(location.hostname) ||
      location.hostname.endsWith(".localhost") ? "local" : "vercel";
    setLoading(true);
    setConfigUnreachable(false);
    setConfigError("");
    async function start() {
      let receivedResponse = false;
      try {
        const response = await fetch("/config", {
          cache: "no-store",
          signal: controller.signal,
        });
        receivedResponse = true;
        const configPayload: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          const detail = configurationErrorText(configPayload) ||
            `The server could not provide its configuration (HTTP ${response.status}).`;
          let diagnostics: PublicConfig | null = null;
          try { diagnostics = parsePublicConfig(configPayload, fallbackMode); }
          catch { /* Error-only responses do not contain public configuration. */ }
          if (diagnostics) {
            if (!active) return;
            setConfig({ ...diagnostics, backendReady: false });
            setConfigError(detail);
            return;
          }
          throw new ApiError(detail, response.status);
        }
        const settings = parsePublicConfig(configPayload, fallbackMode);
        if (!active) return;
        setConfig(settings);
        if (!settings.configured || settings.backendReady === false) return;
        if (!settings.supabaseUrl || !settings.supabasePublishableKey)
          throw new Error("Supabase connection settings are incomplete.");
        activeClient = createClient(
          settings.supabaseUrl,
          settings.supabasePublishableKey,
          {
            auth: {
              storageKey: `nonchalant-auth-${new URL(settings.supabaseUrl).host}`,
              flowType: "pkce",
              persistSession: true,
              autoRefreshToken: true,
              detectSessionInUrl: true,
            },
          },
        );
        clientRef.current = activeClient;
        const { data } = activeClient.auth.onAuthStateChange((event) => {
          if (event === "INITIAL_SESSION") return;
          clearTimeout(authTimer);
          authTimer = setTimeout(() => {
            if (active) void syncIdentity();
          }, 0);
        });
        unsubscribe = () => data.subscription.unsubscribe();
        const oauthError =
          new URLSearchParams(location.hash.slice(1)).get(
            "error_description",
          ) || new URLSearchParams(location.search).get("error_description");
        if (oauthError) {
          setAuthError(oauthError.slice(0, 600));
          history.replaceState(null, "", location.pathname);
        }
        await syncIdentity();
      } catch (failure) {
        if (!active || isCancelled(failure)) return;
        setConfig({
          configured: false,
          backendReady: false,
          mode: fallbackMode,
          supabaseUrl: "",
          supabasePublishableKey: "",
        });
        setConfigUnreachable(!receivedResponse);
        setConfigError(receivedResponse
          ? configurationErrorText(safeMessage(failure)) || "The server configuration is unavailable."
          : "The configuration request could not reach Nonchalant. Check your connection and try again.");
      } finally {
        if (active) setLoading(false);
      }
    }
    void start();
    return () => {
      active = false;
      controller.abort();
      clearTimeout(authTimer);
      unsubscribe?.();
      authSequence.current += 1;
      epochRef.current += 1;
      if (clientRef.current === activeClient) clientRef.current = null;
      void activeClient?.auth.stopAutoRefresh();
    };
  }, [configRevision, syncIdentity]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 6000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!selectedJobId || !identity?.admin) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const started = Date.now();
    const controller = new AbortController();
    setPollPaused(false);
    setPollMessage("Loading job…");
    async function poll() {
      if (cancelled) return;
      try {
        const job = await api<JobDetail>(
          `/api/jobs/${encodeURIComponent(selectedJobId!)}`,
          { signal: controller.signal },
        );
        if (cancelled) return;
        if (job.jobId !== selectedJobId || !Array.isArray(job.tasks))
          throw new Error("The backend returned an unexpected job response.");
        failures = 0;
        setSelectedJob(job);
        setPollMessage("");
        setJobs((current) =>
          current.some((item) => item.jobId === job.jobId)
            ? current.map((item) => (item.jobId === job.jobId ? job : item))
            : [job, ...current],
        );
        if (TERMINAL.has(job.status)) return;
      } catch (failure) {
        if (cancelled || isCancelled(failure)) return;
        failures += 1;
        setPollMessage(
          failures >= 3
            ? "Updates paused after a connection error. Resume when the backend is available."
            : "Connection interrupted. Checking again shortly…",
        );
      }
      if (failures >= 3 || Date.now() - started >= 10 * 60 * 1000) {
        if (failures < 3)
          setPollMessage(
            "Automatic updates paused. Resume to check this job again.",
          );
        setPollPaused(true);
        return;
      }
      timer = setTimeout(
        () => {
          void poll();
        },
        failures ? 5000 : 2500,
      );
    }
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, selectedJobId, pollRevision, identity?.admin, identity?.user.id]);

  useEffect(() => {
    if (!selectedJobId || (view !== "chains" && view !== "jobs")) return;
    const frame = requestAnimationFrame(() =>
      resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [selectedJobId, view]);

  function beginOperation(name: Operation): number {
    if (operationRef.current)
      throw new Error("Please wait for the current request to finish.");
    const token = ++operationSequence.current;
    operationRef.current = { name, token };
    setOperation(name);
    return token;
  }

  async function finishOperation(token: number) {
    if (operationRef.current?.token !== token) return;
    operationRef.current = null;
    setOperation(null);
    if (deferredRefresh.current && identityRef.current?.admin) {
      deferredRefresh.current = false;
      try {
        await refreshWorkspace();
      } catch (failure) {
        if (!isCancelled(failure)) setWorkspaceError(safeMessage(failure));
      }
    }
  }

  async function passwordSignIn(
    email: string,
    password: string,
    onAuthenticated: () => void,
  ) {
    const client = clientRef.current;
    if (!client)
      throw new Error("The sign-in connection is not ready. Reload the page.");
    setAuthBusy(true);
    setAuthError("");
    try {
      const { error } = await client.auth.signInWithPassword({
        email,
        password,
      });
      if (error) throw error;
      onAuthenticated();
      await syncIdentity();
    } finally {
      setAuthBusy(false);
    }
  }

  async function googleSignIn() {
    const client = clientRef.current;
    if (!client)
      throw new Error("The sign-in connection is not ready. Reload the page.");
    setAuthBusy(true);
    setAuthError("");
    try {
      const { error } = await client.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: location.origin + "/" },
      });
      if (error) throw error;
    } catch (failure) {
      setAuthBusy(false);
      throw failure;
    }
  }

  async function signOut() {
    const client = clientRef.current;
    if (!client || operationRef.current) return;
    const token = beginOperation("signout");
    const expectedEpoch = epochRef.current;
    try {
      const { error } = await client.auth.signOut({ scope: "local" });
      if (error) throw error;
      if (epochRef.current !== expectedEpoch && ownerRef.current !== null)
        return;
      authSequence.current += 1;
      resetWorkspace(null);
      setAuthError("");
    } catch (failure) {
      if (!isCancelled(failure)) setToast(safeMessage(failure));
    } finally {
      await finishOperation(token);
    }
  }

  async function refresh() {
    if (operationRef.current) return;
    const token = beginOperation("refresh");
    try {
      await refreshWorkspace();
      setToast("Workspace refreshed.");
    } catch (failure) {
      if (!isCancelled(failure)) setWorkspaceError(safeMessage(failure));
    } finally {
      await finishOperation(token);
    }
  }

  async function saveConnection(
    providerId: number,
    input: KeyInput,
    onConfirmed: () => void,
  ) {
    const token = beginOperation("save");
    try {
      const result = await api<KeyResponse>(
        `/api/providers/${providerId}/key`,
        { method: "PUT", body: input },
      );
      if (!result.saved || !result.connection)
        throw new Error(
          "The backend did not confirm the saved connection. Refresh the workspace before trying again.",
        );
      onConfirmed();
      setProviders((current) =>
        current.map((provider) =>
          provider.id === providerId
            ? { ...provider, connection: result.connection }
            : provider,
        ),
      );
      setToast("Provider connection saved.");
      try {
        await refreshWorkspace();
      } catch (failure) {
        if (!isCancelled(failure))
          setWorkspaceError(
            "The connection was saved, but the workspace could not refresh. Use Refresh to reload it.",
          );
      }
    } finally {
      await finishOperation(token);
    }
  }

  async function refreshAfterRegistrySave() {
    try {
      await refreshWorkspace();
    } catch (failure) {
      if (!isCancelled(failure))
        setWorkspaceError("The registry record was saved, but the workspace could not refresh. Use Refresh to reload it.");
    }
  }

  async function saveProvider(id: number | null, input: ProviderInput, onConfirmed: () => void) {
    const operationToken = beginOperation("registry");
    try {
      const result = await api<SavedProviderResponse>(id === null ? "/api/providers" : `/api/providers/${id}`, {
        method: id === null ? "POST" : "PATCH", body: input,
      });
      if (!result.saved || !result.provider || !Number.isSafeInteger(result.provider.id) ||
        result.provider.id <= 0 || typeof result.provider.name !== "string" ||
        !(result.provider.api_adapter === null || Object.hasOwn(ADAPTERS, result.provider.api_adapter ?? "")) ||
        !(result.provider.api_base_url === null || typeof result.provider.api_base_url === "string") ||
        (id !== null && result.provider.id !== id))
        throw new Error("The backend did not confirm the provider save. Refresh before trying again.");
      const provider = result.provider;
      setProviders((current) => {
        const previous = current.find((item) => item.id === provider.id);
        return [...current.filter((item) => item.id !== provider.id), {
          ...provider, connection: previous?.connection ? {
            ...previous.connection,
            needsKeyUpdate: previous.connection.adapter !== provider.api_adapter ||
              (previous.connection.baseUrl ?? null) !== provider.api_base_url,
          } : null,
        }].sort((a, b) => a.id - b.id);
      });
      onConfirmed();
      setToast(id === null ? "Provider registered." : "Provider updated.");
      await refreshAfterRegistrySave();
    } finally {
      await finishOperation(operationToken);
    }
  }

  async function saveModel(id: number | null, input: ModelInput, onConfirmed: () => void) {
    const operationToken = beginOperation("registry");
    try {
      const result = await api<SavedModelResponse>(id === null ? "/api/models" : `/api/models/${id}`, {
        method: id === null ? "POST" : "PATCH", body: input,
      });
      const model = result.model;
      if (!result.saved || !model || !Number.isSafeInteger(model.id) || model.id <= 0 ||
        typeof model.name !== "string" || typeof model.provider_model_id !== "string" ||
        !Number.isSafeInteger(model.llm_provider_id) || model.llm_provider_id <= 0 ||
        typeof model.is_temperature_supported !== "boolean" || (id !== null && model.id !== id))
        throw new Error("The backend did not confirm the model save. Refresh before trying again.");
      setModels((current) => [...current.filter((item) => item.id !== model.id), model].sort((a, b) => a.id - b.id));
      onConfirmed();
      setToast(id === null ? "Model registered." : "Model updated.");
      await refreshAfterRegistrySave();
    } finally {
      await finishOperation(operationToken);
    }
  }

  function selectJob(id: string) {
    setSelectedJobId(id);
    setSelectedJob(null);
    setRetryError("");
    setPollMessage("Loading job…");
    setPollPaused(false);
    setPollRevision((value) => value + 1);
    resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function saveChain(id: string | null, input: ChainInput, onConfirmed: () => void) {
    const operationToken = beginOperation("chain-save");
    try {
      const result = await api<{ saved: boolean; chain: ChainDefinition }>(id ? `/api/chains/${encodeURIComponent(id)}` : "/api/chains", {
        method: id ? "PUT" : "POST", body: input,
      });
      const chain = result.chain;
      if (!result.saved || !chain || typeof chain.id !== "string" || !Number.isSafeInteger(chain.revision) ||
        chain.revision < 1 || !Array.isArray(chain.steps) || (id !== null && id !== chain.id))
        throw new Error("The backend did not confirm this chain save. Refresh before saving again.");
      setChains((current) => [...current.filter((item) => item.id !== chain.id), chain]);
      onConfirmed();
      setToast("Chain saved.");
      try { await refreshWorkspace(); }
      catch (failure) { if (!isCancelled(failure)) setWorkspaceError("The chain was saved, but the workspace could not refresh. Use Refresh to reload it."); }
    } finally { await finishOperation(operationToken); }
  }

  async function previewChain(id: string, input: ChainRunInput) {
    const operationToken = beginOperation("chain-preview");
    try {
      const preview = await api<ChainPreview>(`/api/chains/${encodeURIComponent(id)}/preview`, { method: "POST", body: input });
      if (preview.chainId !== id || !Array.isArray(preview.steps) || !Array.isArray(preview.issues))
        throw new Error("The backend returned an unexpected chain preview.");
      return preview;
    } finally { await finishOperation(operationToken); }
  }

  async function runChain(id: string, input: ChainRunInput, idempotencyKey: string) {
    const token = beginOperation("generate");
    try {
      const result = await api<{ jobId: string }>(`/api/chains/${encodeURIComponent(id)}/runs`, {
        method: "POST",
        body: input,
        headers: { "Idempotency-Key": idempotencyKey },
      });
      if (typeof result.jobId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result.jobId))
        throw new Error(
          "The backend did not return a job ID. Check Jobs before submitting the chain again.",
        );
      selectJob(result.jobId);
      setToast("Chain queued.");
    } finally {
      await finishOperation(token);
    }
  }

  async function retryJob() {
    if (!selectedJobId || operationRef.current) return;
    const token = beginOperation("retry");
    setRetryError("");
    try {
      await api<{ jobId: string }>(
        `/api/jobs/${encodeURIComponent(selectedJobId)}/retry`,
        { method: "POST", body: {} },
      );
      selectJob(selectedJobId);
    } catch (failure) {
      if (!isCancelled(failure)) setRetryError(safeMessage(failure));
    } finally {
      await finishOperation(token);
    }
  }

  const admin = identity?.admin === true;
  const busy = operation !== null;
  return (
    <>
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="Nonchalant home">
          <span className="brand-symbol" aria-hidden="true">
            n.
          </span>
          <span>
            nonchalant<small>THE GENERATION BACKEND</small>
          </span>
        </a>
        <div className="nav-label">WORKSPACE</div>
        <nav aria-label="Workspace navigation">
          {(["connections", "registry", "chains", "jobs"] as const).map((name) => (
            <button
              key={name}
              className={`nav-item ${view === name ? "active" : ""}`}
              aria-current={view === name ? "page" : undefined}
              disabled={!admin || busy}
              onClick={() => setView(name)}
            >
              <span className="nav-icon" aria-hidden="true">
                {VIEW_ICONS[name]}
              </span>
              {VIEW_LABELS[name]}
              <span className="nav-count">
                  {name === "connections"
                    ? providers.filter(
                        (provider) => provider.connection?.hasKey,
                      ).length || (admin ? 0 : "—")
                    : name === "registry"
                      ? models.length || (admin ? 0 : "—")
                      : name === "chains"
                        ? chains.length || (admin ? 0 : "—")
                      : jobs.length || (admin ? 0 : "—")}
              </span>
            </button>
          ))}
        </nav>
        <div className="sidebar-note">
          <span className="small-brand" aria-hidden="true">
            C
          </span>
          <div>
            Made for Chucklesome<small>Models, connected.</small>
          </div>
        </div>
      </aside>
      <div className="app-shell">
        <header className="topbar">
          <div className="breadcrumb">
            Backend workspace <span>/</span>
            <strong>{VIEW_LABELS[view]}</strong>
          </div>
          <div className="header-actions">
            <span className="instance-label">
              {config?.mode === "vercel" ? "Hosted instance" : "Local instance"}
            </span>
            {identity && (
              <button
                className="text-button"
                disabled={busy}
                onClick={() => {
                  void signOut();
                }}
              >
                Sign out
              </button>
            )}
            <span
              className="avatar"
              aria-label="Your account"
              title={identity?.user.email || "Your account"}
            >
              {identity?.user.email?.[0]?.toUpperCase() || "N"}
            </span>
          </div>
        </header>
        <main>
          {loading ? (
            <div className="loading-state" role="status">
              <span className="loading-line" />
              Connecting to your backend…
            </div>
          ) : !config?.configured || config.backendReady === false ? (
            <ConfigurationView
              unreachable={configUnreachable}
              error={configError}
              mode={config?.mode}
              missingSettings={config?.missingSettings}
              invalidSettings={config?.invalidSettings}
              onRetry={() => setConfigRevision((value) => value + 1)}
            />
          ) : !identity ? (
            <AuthView
              busy={authBusy}
              error={authError}
              onPasswordSignIn={passwordSignIn}
              onGoogleSignIn={googleSignIn}
            />
          ) : !admin ? (
            <AccessView
              identity={identity}
              onRetry={() => {
                void syncIdentity();
              }}
              onToast={setToast}
            />
          ) : (
            <div key={identity.user.id}>
              <section className="page-heading">
                <div>
                  <span className="eyebrow">YOUR GENERATION WORKSPACE</span>
                  <h1>{TITLES[view][0]}</h1>
                  <p>{TITLES[view][1]}</p>
                </div>
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void refresh();
                  }}
                >
                  <span aria-hidden="true">⟳</span>
                  {operation === "refresh" ? "Refreshing…" : "Refresh"}
                </button>
              </section>
              <InlineError text={workspaceError} />
              <section hidden={view !== "connections"}>
                <Connections
                  providers={providers}
                  busy={busy}
                  saving={operation === "save"}
                  onSave={saveConnection}
                  onRegistry={() => setView("registry")}
                />
              </section>
              <section hidden={view !== "chains"}>
                <InlineError text={chainError} />
                <PromptChains
                  chains={chains}
                  providers={providers}
                  models={models}
                  busy={busy || Boolean(chainError)}
                  submitting={operation === "generate"}
                  onRun={runChain}
                  onSave={saveChain}
                  onPreview={previewChain}
                />
              </section>
              <section hidden={view !== "registry"}>
                <Registry
                  providers={providers}
                  models={models}
                  busy={busy}
                  onSaveProvider={saveProvider}
                  onSaveModel={saveModel}
                />
              </section>
              <section hidden={view !== "jobs"}>
                <Jobs jobs={jobs} busy={busy} onSelect={selectJob} />
              </section>
              {selectedJobId && (view === "chains" || view === "jobs") && (
                <JobResult
                  jobId={selectedJobId}
                  job={selectedJob}
                  busy={busy}
                  retrying={operation === "retry"}
                  paused={pollPaused}
                  pollMessage={pollMessage}
                  retryError={retryError}
                  resultRef={resultRef}
                  onResume={() => setPollRevision((value) => value + 1)}
                  onRetry={() => {
                    void retryJob();
                  }}
                />
              )}
            </div>
          )}
          <footer>
            Nonchalant <span>·</span> The generation backend for Chucklesome
          </footer>
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </>
  );
}
