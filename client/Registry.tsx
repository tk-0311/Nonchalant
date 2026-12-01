"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { InlineError } from "./components";
import { ADAPTERS, defaultAdapterForProvider, isCancelled, safeMessage } from "./types";
import type { Adapter, Model, ModelInput, Provider, ProviderInput } from "./types";

type RegistryTab = "models" | "providers";

export interface RegistryProps {
  providers: Provider[];
  models: Model[];
  busy: boolean;
  onSaveProvider: (
    id: number | null,
    input: ProviderInput,
    onConfirmed: () => void,
  ) => Promise<void>;
  onSaveModel: (
    id: number | null,
    input: ModelInput,
    onConfirmed: () => void,
  ) => Promise<void>;
}

export function Registry({
  providers,
  models,
  busy,
  onSaveProvider,
  onSaveModel,
}: RegistryProps) {
  const [tab, setTab] = useState<RegistryTab>("models");
  const [search, setSearch] = useState("");
  const [providerId, setProviderId] = useState<number | null>(null);
  const [providerName, setProviderName] = useState("");
  const [providerAdapter, setProviderAdapter] = useState<Adapter | "">("");
  const [providerAdapterEdited, setProviderAdapterEdited] = useState(false);
  const [providerBaseUrl, setProviderBaseUrl] = useState("");
  const [providerError, setProviderError] = useState("");
  const [modelId, setModelId] = useState<number | null>(null);
  const [modelName, setModelName] = useState("");
  const [modelProviderId, setModelProviderId] = useState("");
  const [providerModelId, setProviderModelId] = useState("");
  const [temperatureSupported, setTemperatureSupported] = useState(false);
  const [modelError, setModelError] = useState("");
  const [savingProvider, setSavingProvider] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [addingForModel, setAddingForModel] = useState(false);
  const [pendingProvider, setPendingProvider] = useState<{
    name: string;
    existingIds: number[];
  } | null>(null);
  const providerSubmitting = useRef(false);
  const modelSubmitting = useRef(false);
  const providerField = useRef<HTMLInputElement>(null);
  const modelField = useRef<HTMLInputElement>(null);
  const focusRequest = useRef<RegistryTab | null>(null);
  const locked = busy || savingProvider || savingModel;
  const missingProvider = providerId !== null && !providers.some((item) => item.id === providerId);
  const editingProvider = providers.find((item) => item.id === providerId);
  const settingsChanged = editingProvider && (editingProvider.api_adapter !== providerAdapter ||
    (editingProvider.api_base_url || "") !== (providerAdapter === "openai_compatible" ? providerBaseUrl.trim() : ""));
  const missingModel = modelId !== null && !models.some((item) => item.id === modelId);
  const selectedProvider = providers.find((item) => String(item.id) === modelProviderId);

  const providerNames = useMemo(
    () => new Map(providers.map((item) => [item.id, item.name])),
    [providers],
  );
  const modelCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const model of models)
      counts.set(model.llm_provider_id, (counts.get(model.llm_provider_id) || 0) + 1);
    return counts;
  }, [models]);
  const query = search.trim().toLowerCase();
  const visibleProviders = useMemo(() => providers.filter((item) =>
    `${item.id} ${item.name}`.toLowerCase().includes(query),
  ), [providers, query]);
  const visibleModels = useMemo(() => models.filter((item) =>
    `${item.id} ${item.name} ${item.provider_model_id} ${item.llm_provider_id} ${providerNames.get(item.llm_provider_id) || ""}`
      .toLowerCase().includes(query),
  ), [models, providerNames, query]);

  function focusForm(nextTab: RegistryTab) {
    if (tab === nextTab) {
      const field = nextTab === "providers" ? providerField.current : modelField.current;
      field?.scrollIntoView({ behavior: "smooth", block: "center" });
      field?.focus({ preventScroll: true });
    } else {
      focusRequest.current = nextTab;
      setTab(nextTab);
    }
  }

  useEffect(() => {
    if (focusRequest.current !== tab) return;
    focusRequest.current = null;
    const field = tab === "providers" ? providerField.current : modelField.current;
    field?.scrollIntoView({ behavior: "smooth", block: "center" });
    field?.focus({ preventScroll: true });
  }, [tab]);

  useEffect(() => {
    if (!pendingProvider) return;
    const created = providers.find((provider) =>
      !pendingProvider.existingIds.includes(provider.id) &&
      provider.name.toLowerCase() === pendingProvider.name.toLowerCase(),
    );
    if (!created) return;
    setModelProviderId(String(created.id));
    setPendingProvider(null);
    setAddingForModel(false);
    focusRequest.current = "models";
    setTab("models");
  }, [pendingProvider, providers]);

  function resetProvider() {
    setProviderId(null);
    setProviderName("");
    setProviderAdapter("");
    setProviderAdapterEdited(false);
    setProviderBaseUrl("");
    setProviderError("");
  }

  function cancelProvider() {
    resetProvider();
    setPendingProvider(null);
    if (addingForModel) focusForm("models");
    setAddingForModel(false);
  }

  function resetModel() {
    setModelId(null);
    setModelName("");
    setModelProviderId("");
    setProviderModelId("");
    setTemperatureSupported(false);
    setModelError("");
  }

  function editProvider(provider: Provider) {
    if (locked) return;
    setProviderId(provider.id);
    setProviderName(provider.name);
    setProviderAdapter(provider.api_adapter ?? "");
    setProviderAdapterEdited(true);
    setProviderBaseUrl(provider.api_base_url ?? "");
    setProviderError("");
    setAddingForModel(false);
    setPendingProvider(null);
    focusForm("providers");
  }

  function editModel(model: Model) {
    if (locked) return;
    setModelId(model.id);
    setModelName(model.name);
    setModelProviderId(String(model.llm_provider_id));
    setProviderModelId(model.provider_model_id);
    setTemperatureSupported(model.is_temperature_supported);
    setModelError("");
    focusForm("models");
  }

  function addProviderForModel() {
    if (locked) return;
    resetProvider();
    setAddingForModel(true);
    setPendingProvider(null);
    focusForm("providers");
  }

  async function submitProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || providerSubmitting.current || missingProvider) return;
    const name = providerName.trim();
    if (!name || name.length > 160) {
      setProviderError("Enter a provider name between 1 and 160 characters.");
      return;
    }
    if (!providerAdapter) {
      setProviderError("Choose an API format for this provider.");
      return;
    }
    if (providerAdapter === "openai_compatible" && (!providerBaseUrl.trim() || providerBaseUrl.trim().length > 500)) {
      setProviderError("Enter the provider’s HTTPS API base URL.");
      return;
    }
    providerSubmitting.current = true;
    setSavingProvider(true);
    setProviderError("");
    let confirmed = false;
    try {
      await onSaveProvider(providerId, {
        name,
        api_adapter: providerAdapter,
        api_base_url: providerAdapter === "openai_compatible" ? providerBaseUrl.trim() : null,
      }, () => {
        confirmed = true;
        if (providerId === null && addingForModel)
          setPendingProvider({ name, existingIds: providers.map((item) => item.id) });
        resetProvider();
      });
      if (!confirmed)
        setProviderError("The save was not confirmed. Refresh the registry before trying again.");
    } catch (failure) {
      if (!isCancelled(failure)) setProviderError(confirmed
        ? "The provider was saved, but the registry could not refresh. Use Refresh before saving again."
        : safeMessage(failure));
    } finally {
      providerSubmitting.current = false;
      setSavingProvider(false);
    }
  }

  async function submitModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || modelSubmitting.current || missingModel) return;
    const name = modelName.trim();
    const identifier = providerModelId.trim();
    if (!name || name.length > 160 || !identifier || identifier.length > 300) {
      setModelError("Enter a display name and the provider’s exact model ID.");
      return;
    }
    if (!selectedProvider) {
      setModelError("Choose a registered provider for this model.");
      return;
    }
    modelSubmitting.current = true;
    setSavingModel(true);
    setModelError("");
    let confirmed = false;
    try {
      await onSaveModel(modelId, {
        name,
        provider_model_id: identifier,
        llm_provider_id: selectedProvider.id,
        is_temperature_supported: temperatureSupported,
      }, () => {
        confirmed = true;
        resetModel();
      });
      if (!confirmed)
        setModelError("The save was not confirmed. Refresh the registry before trying again.");
    } catch (failure) {
      if (!isCancelled(failure)) setModelError(confirmed
        ? "The model was saved, but the registry could not refresh. Use Refresh before saving again."
        : safeMessage(failure));
    } finally {
      modelSubmitting.current = false;
      setSavingModel(false);
    }
  }

  return (
    <div className="registry-workspace">
      <div className="registry-switcher" role="group" aria-label="Registry records">
        <button type="button" className={`button ${tab === "models" ? "primary" : "secondary"}`}
          aria-pressed={tab === "models"} aria-controls="registry-models" disabled={locked}
          onClick={() => setTab("models")}>Models <span className="count-badge">{models.length}</span></button>
        <button type="button" className={`button ${tab === "providers" ? "primary" : "secondary"}`}
          aria-pressed={tab === "providers"} aria-controls="registry-providers" disabled={locked}
          onClick={() => setTab("providers")}>Providers <span className="count-badge">{providers.length}</span></button>
      </div>
      <div className="registry-search">
        <label htmlFor="registry-search">Search registry</label>
        <input id="registry-search" type="search" value={search} disabled={locked}
          placeholder="Search names, providers, model IDs…"
          onChange={(event) => setSearch(event.target.value)} />
      </div>

      <section id="registry-models" aria-label="Model registry" hidden={tab !== "models"}>
        <div className="connection-layout">
          <article className="panel form-panel">
            <div className="panel-heading">
              <span className="section-icon" aria-hidden="true">▦</span>
              <div><h2>{modelId === null ? "Register a model" : "Edit model"}</h2>
                <p>{modelId === null ? "Make a provider’s model available to your workspace." : "Update this model’s registry details."}</p></div>
            </div>
            <form onSubmit={(event) => { void submitModel(event); }} aria-busy={savingModel}>
              <label htmlFor="registry-model-name">Display name</label>
              <input ref={modelField} id="registry-model-name" name="name" value={modelName}
                maxLength={160} required disabled={locked} placeholder="e.g. Caption model"
                onChange={(event) => setModelName(event.target.value)} />
              <div className="label-row">
                <label htmlFor="registry-model-provider">Provider</label>
                <button type="button" className="table-action" disabled={locked}
                  onClick={addProviderForModel}>Add provider</button>
              </div>
              <div className="select-wrap">
                <select id="registry-model-provider" name="llm_provider_id" value={modelProviderId}
                  required disabled={locked || !providers.length}
                  onChange={(event) => setModelProviderId(event.target.value)}>
                  <option value="">{providers.length ? "Choose a provider" : "Register a provider first"}</option>
                  {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                </select>
              </div>
              {modelProviderId && !selectedProvider && <InlineError text="The selected provider is no longer available. Choose a provider before saving." />}
              <label htmlFor="registry-provider-model-id">Provider model ID</label>
              <input id="registry-provider-model-id" name="provider_model_id" value={providerModelId}
                maxLength={300} required disabled={locked} spellCheck={false}
                aria-describedby="registry-model-id-help" placeholder="Exact ID from your provider"
                onChange={(event) => setProviderModelId(event.target.value)} />
              <p id="registry-model-id-help" className="field-help">Use the exact model identifier from your provider.</p>
              <label htmlFor="registry-model-temperature">Temperature support</label>
              <div className="select-wrap">
                <select id="registry-model-temperature" name="is_temperature_supported"
                  value={String(temperatureSupported)} disabled={locked}
                  onChange={(event) => setTemperatureSupported(event.target.value === "true")}>
                  <option value="false">Not supported</option>
                  <option value="true">Supported</option>
                </select>
              </div>
              <InlineError text={missingModel
                ? "This model is no longer in the loaded registry. Refresh or cancel this edit before saving."
                : modelError} />
              <div className="form-footer">
                {modelId !== null ? <button className="button secondary" type="button" disabled={locked} onClick={resetModel}>Cancel edit</button>
                  : <span className="field-help">Saved models are available for prompt chain steps.</span>}
                <button className="button primary" type="submit"
                  disabled={locked || !selectedProvider || missingModel}>
                  {savingModel ? "Saving…" : modelId === null ? "Add model" : "Save model changes"}
                </button>
              </div>
            </form>
          </article>
          <article className="panel jobs-panel">
            <div className="registry-heading"><div><h2>Registered models</h2>
              <p>{query ? `${visibleModels.length} of ${models.length} models match` : `${models.length} models available`}</p></div></div>
            <div className="table-scroll"><table>
              <thead><tr><th>Model</th><th>Provider</th><th>Temperature</th><th><span className="visually-hidden">Actions</span></th></tr></thead>
              <tbody>{visibleModels.map((model) => <tr key={model.id}>
                <td><strong>{model.name}</strong><br /><span className="id-cell">{model.provider_model_id}</span><br /><span className="subtle-label">ID {model.id}</span></td>
                <td>{providerNames.get(model.llm_provider_id) || "Unavailable provider"}<br /><span className="subtle-label">ID {model.llm_provider_id}</span></td>
                <td>{model.is_temperature_supported ? "Supported" : "Not supported"}</td>
                <td><button className="table-action" type="button" disabled={locked}
                  aria-label={`Edit model ${model.name}`} onClick={() => editModel(model)}>Edit</button></td>
              </tr>)}</tbody>
            </table></div>
            {!visibleModels.length && <div className="empty-state"><span aria-hidden="true">▦</span>
              <h3>{models.length ? "No models match your search" : "No models registered"}</h3>
              <p>{models.length ? "Try a model name, provider or model ID." : "Register a provider, then add its models here."}</p></div>}
          </article>
        </div>
      </section>

      <section id="registry-providers" aria-label="Provider registry" hidden={tab !== "providers"}>
        <div className="connection-layout">
          <article className="panel form-panel">
            <div className="panel-heading"><span className="section-icon" aria-hidden="true">◈</span>
              <div><h2>{providerId === null ? "Register a provider" : "Edit provider"}</h2>
                <p>{addingForModel ? "Create the provider for your model." : "Manage provider names and API settings."}</p></div></div>
            <form onSubmit={(event) => { void submitProvider(event); }} aria-busy={savingProvider}>
              <label htmlFor="registry-provider-name">Provider name</label>
              <input ref={providerField} id="registry-provider-name" name="name" value={providerName}
                maxLength={160} required disabled={locked} placeholder="e.g. OpenAI"
                onChange={(event) => {
                  const name = event.target.value;
                  setProviderName(name);
                  if (providerId === null && !providerAdapterEdited)
                    setProviderAdapter(defaultAdapterForProvider({ id: 0, name, connection: null }));
                }} />
              <label htmlFor="registry-provider-adapter">API format</label>
              <div className="select-wrap">
                <select id="registry-provider-adapter" name="api_adapter" value={providerAdapter}
                  required disabled={locked} onChange={(event) => {
                    setProviderAdapter(event.target.value as Adapter | "");
                    setProviderAdapterEdited(true);
                  }}>
                  <option value="">Choose an API format</option>
                  {(Object.entries(ADAPTERS) as [Adapter, string][]).map(([value, label]) =>
                    <option key={value} value={value}>{label}</option>)}
                </select>
              </div>
              {providerAdapter === "openai_compatible" && <>
                <label htmlFor="registry-provider-base-url">API base URL</label>
                <input id="registry-provider-base-url" name="api_base_url" type="url" value={providerBaseUrl}
                  maxLength={500} required disabled={locked} spellCheck={false}
                  placeholder="https://your-provider.example/v1"
                  onChange={(event) => setProviderBaseUrl(event.target.value)} />
                <p className="field-help">Use your provider’s HTTPS API endpoint. Its hostname must be allowed by the workspace.</p>
              </>}
              <p className="field-help">Configure API credentials separately in Connections.</p>
              {settingsChanged && editingProvider.connection?.hasKey && <p className="field-help">
                After changing the API format or endpoint, update this provider’s key in Connections before running models.
              </p>}
              {addingForModel && <p className="field-help">After registration, this provider will be selected in your model form.</p>}
              <InlineError text={missingProvider
                ? "This provider is no longer in the loaded registry. Refresh or cancel this edit before saving."
                : providerError} />
              <div className="form-footer">
                {providerId !== null || addingForModel ? <button className="button secondary" type="button" disabled={locked} onClick={cancelProvider}>Cancel</button>
                  : <span className="field-help">A saved provider can have multiple models.</span>}
                <button className="button primary" type="submit" disabled={locked || missingProvider}>
                  {savingProvider ? "Saving…" : providerId === null ? "Add provider" : "Save provider changes"}
                </button>
              </div>
            </form>
          </article>
          <article className="panel jobs-panel">
            <div className="registry-heading"><div><h2>Registered providers</h2>
              <p>{query ? `${visibleProviders.length} of ${providers.length} providers match` : `${providers.length} providers available`}</p></div></div>
            <div className="table-scroll"><table>
              <thead><tr><th>Provider</th><th>API format</th><th>Models</th><th><span className="visually-hidden">Actions</span></th></tr></thead>
              <tbody>{visibleProviders.map((provider) => <tr key={provider.id}>
                <td><strong>{provider.name}</strong><br /><span className="id-cell">ID {provider.id}</span></td>
                <td>{provider.api_adapter ? ADAPTERS[provider.api_adapter] : "Not configured"}
                  {provider.api_base_url && <><br /><span className="id-cell">{provider.api_base_url}</span></>}</td>
                <td>{modelCounts.get(provider.id) || 0}</td>
                <td><button className="table-action" type="button" disabled={locked}
                  aria-label={`Edit provider ${provider.name}`} onClick={() => editProvider(provider)}>Edit</button></td>
              </tr>)}</tbody>
            </table></div>
            {!visibleProviders.length && <div className="empty-state"><span aria-hidden="true">◈</span>
              <h3>{providers.length ? "No providers match your search" : "No providers registered"}</h3>
              <p>{providers.length ? "Try a provider name or ID." : "Add your first provider, then register its models."}</p></div>}
          </article>
        </div>
      </section>
      <div className="helper-note"><span aria-hidden="true">ⓘ</span><p>
        Registry changes are shared with Chucklesome. Add provider API keys in Connections to run your models.
      </p></div>
    </div>
  );
}
