"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { InlineError } from "./components";
import { isCancelled, safeMessage } from "./types";
import type { ChainDefinition, ChainInput, ChainRunInput, ChainStepDefinition, ChainPreview, Model, Provider } from "./types";

export interface PromptChainsProps {
  chains: ChainDefinition[];
  models: Model[];
  providers: Provider[];
  busy: boolean;
  submitting?: boolean;
  onSave: (id: string | null, input: ChainInput, onConfirmed: () => void) => Promise<void>;
  onRun: (id: string, input: ChainRunInput, idempotencyKey: string) => Promise<void>;
  onPreview: (id: string, input: ChainRunInput) => Promise<ChainPreview>;
}

interface Draft { id: string | null; input: ChainInput }
interface PendingSubmission { serialized: string; key: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VARIABLE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RESERVED_VARIABLES = new Set(["constructor", "prototype", "__proto__"]);

export function buildChainRunInput(input: string, image: string, variableText: string): ChainRunInput {
  if (input.length > 60000) throw new Error("Text input must contain no more than 60,000 characters.");
  const imageId = image.trim().toLowerCase();
  if (imageId && !UUID.test(imageId)) throw new Error("Enter a valid image UUID or leave the image field empty.");
  let values: unknown;
  try { values = JSON.parse(variableText.trim() || "{}"); } catch { throw new Error("Variables must be a JSON object with text values."); }
  if (!values || typeof values !== "object" || Array.isArray(values))
    throw new Error("Variables must be a JSON object with text values.");
  const entries = Object.entries(values);
  if (entries.length > 32 || entries.some(([key, value]) =>
    !VARIABLE.test(key) || RESERVED_VARIABLES.has(key) || typeof value !== "string" || value.length > 12000))
    throw new Error("Use up to 32 variables with simple names and text values of up to 12,000 characters.");
  if (input.length + entries.reduce((total, [, value]) => total + (value as string).length, 0) > 100000)
    throw new Error("The combined text input and variable values must contain no more than 100,000 characters.");
  const variables = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) as Record<string, string>;
  return { input, ...(imageId ? { imageId } : {}), variables };
}

export function chainRunSubmission(
  chainId: string, input: ChainRunInput, previous: PendingSubmission | null,
  createKey: () => string = () => crypto.randomUUID(),
): PendingSubmission {
  const variables = Object.fromEntries(Object.entries(input.variables).sort(([a], [b]) => a.localeCompare(b)));
  const serialized = JSON.stringify({ chainId, ...input, variables });
  return previous?.serialized === serialized ? previous : { serialized, key: createKey() };
}

export function buildChainDraftInput(value: ChainInput, models: Model[]): ChainInput {
  const name = value.name.trim();
  const description = value.description.trim();
  if (!name || name.length > 160) throw new Error("Enter a chain name between 1 and 160 characters.");
  if (description.length > 2000) throw new Error("The chain description must be no longer than 2,000 characters.");
  if (!value.steps.length || value.steps.length > 20) throw new Error("A chain must have between 1 and 20 steps.");
  const seen = new Set<string>();
  const steps = value.steps.map((step, index) => {
    const label = "Step " + (index + 1);
    if (!UUID.test(step.id) || seen.has(step.id)) throw new Error(label + " has an invalid identity. Add it again.");
    seen.add(step.id);
    if (!step.name.trim() || step.name.trim().length > 160) throw new Error(label + " needs a name of up to 160 characters.");
    const model = models.find((item) => item.id === step.modelId);
    if (!model) throw new Error(label + " needs an available model from Model Registry.");
    if (!(step.systemPrompt + step.userPrompt).trim() || step.systemPrompt.length + step.userPrompt.length > 64000)
      throw new Error(label + " needs prompts totaling between 1 and 64,000 characters.");
    for (const prompt of [step.systemPrompt, step.userPrompt]) {
      for (const match of prompt.matchAll(/\{\{([^{}]+)\}\}/g)) {
        const key = match[1].trim();
        if (!/^(input|previous|image_description|additional_context|step:\d+|var:[A-Za-z][A-Za-z0-9_]{0,63})$/.test(key) ||
          (key.startsWith("var:") && RESERVED_VARIABLES.has(key.slice(4))))
          throw new Error(label + " has an unsupported prompt placeholder.");
        if (key.startsWith("step:") && (Number(key.slice(5)) < 1 || Number(key.slice(5)) > index))
          throw new Error(label + " refers to a step that has not run yet.");
      }
      const remaining = prompt.replace(/\{\{[^{}]+\}\}/g, "");
      if (remaining.includes("{{") || remaining.includes("}}"))
        throw new Error(label + " has an incomplete prompt placeholder.");
    }
    const temperature = model.is_temperature_supported ? step.temperature : null;
    if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2))
      throw new Error(label + " temperature must be between 0 and 2.");
    return {
      ...step, name: step.name.trim(), temperature,
      ...(step.purpose === "image_description" ? { inputMode: "image" as const, outputFormat: "text" as const }
        : { descriptionPolicy: "always" as const }),
    };
  });
  return { name, description, steps, ...(value.expectedRevision !== undefined ? { expectedRevision: value.expectedRevision } : {}) };
}

export function promptChainReadiness(chain: ChainDefinition, models: Model[], providers: Provider[], preview: ChainPreview | null = null): string[] {
  const issues = new Set<string>();
  if (!chain.steps.length) issues.add("Add at least one step before running.");
  for (const step of chain.steps) {
    const canReuse = step.purpose === "image_description" && (step.descriptionPolicy === "saved_only" ||
      preview?.steps.some((item) => item.id === step.id && item.willReuseDescription));
    const model = models.find((item) => item.id === step.modelId);
    if (!model) { issues.add(step.name + " needs an available model in Model Registry."); continue; }
    if (canReuse) continue;
    const provider = providers.find((item) => item.id === model.llm_provider_id);
    if (!provider) issues.add(model.name + " needs an available provider in Model Registry.");
    else if (!provider.api_adapter || (provider.api_adapter === "openai_compatible" && !provider.api_base_url))
      issues.add("Configure " + provider.name + "’s API settings in Model Registry.");
    else if (!provider.connection?.hasKey)
      issues.add("Add " + provider.name + "’s API key in Connections.");
    else if (provider.connection.needsKeyUpdate || provider.connection.adapter !== provider.api_adapter ||
      (provider.connection.baseUrl ?? null) !== (provider.api_base_url ?? null))
      issues.add("Update " + provider.name + "’s key for its current API settings.");
  }
  return [...issues];
}

function newStep(models: Model[], index: number): ChainStepDefinition {
  return { id: crypto.randomUUID(), name: "Step " + (index + 1), modelId: models[0]?.id ?? 0,
    systemPrompt: "", userPrompt: "", inputMode: "text", outputFormat: "text",
    purpose: "general", descriptionPolicy: "always", temperature: null };
}

export function PromptChains({ chains, models, providers, busy, submitting = false, onSave, onRun, onPreview }: PromptChainsProps) {
  const [selectedId, setSelectedId] = useState<string | null>(() => chains[0]?.id ?? null);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftError, setDraftError] = useState("");
  const [input, setInput] = useState("");
  const [imageId, setImageId] = useState("");
  const [variables, setVariables] = useState("{}");
  const [preview, setPreview] = useState<ChainPreview | null>(null);
  const [runError, setRunError] = useState("");
  const [working, setWorking] = useState<"save" | "preview" | "run" | null>(null);
  const workingRef = useRef(false);
  const pending = useRef<PendingSubmission | null>(null);
  const pendingSelection = useRef<{ name: string; knownIds: string[] } | null>(null);
  const selected = chains.find((item) => item.id === selectedId);
  const locked = busy || submitting || working !== null;
  const currentPreview = preview && selected && preview.chainId === selected.id && preview.revision === selected.revision ? preview : null;
  const readiness = selected ? promptChainReadiness(selected, models, providers, currentPreview) : [];
  const missingDraft = Boolean(draft?.id && !chains.some((item) => item.id === draft.id));
  const query = search.trim().toLowerCase();
  const visibleChains = useMemo(() => chains.filter((chain) =>
    (chain.name + " " + chain.description).toLowerCase().includes(query)), [chains, query]);

  useEffect(() => {
    if (pendingSelection.current) {
      const wanted = pendingSelection.current;
      const created = chains.find((item) => !wanted.knownIds.includes(item.id) && item.name === wanted.name);
      if (created) { setSelectedId(created.id); pendingSelection.current = null; return; }
    }
    if (selectedId && chains.some((item) => item.id === selectedId)) return;
    setSelectedId(chains[0]?.id ?? null);
    setPreview(null);
  }, [chains, selectedId]);

  function changeRunInput() { setPreview(null); setRunError(""); }
  function beginNew() {
    setDraft({ id: null, input: { name: "", description: "", steps: [newStep(models, 0)] } });
    setDraftError(""); setPreview(null); setRunError("");
  }
  function edit(chain: ChainDefinition, clone = false) {
    setDraft({ id: clone ? null : chain.id, input: {
      name: clone ? "Copy of " + chain.name : chain.name, description: chain.description,
      steps: chain.steps.map((step) => ({ ...step, ...(clone ? { id: crypto.randomUUID() } : {}) })),
      ...(clone ? {} : { expectedRevision: chain.revision }),
    } });
    setDraftError(""); setPreview(null); setRunError("");
  }
  function updateDraft(values: Partial<ChainInput>) {
    setDraft((current) => current ? { ...current, input: { ...current.input, ...values } } : null); setDraftError("");
  }
  function updateStep(index: number, values: Partial<ChainStepDefinition>) {
    if (!draft) return;
    updateDraft({ steps: draft.input.steps.map((step, at) => at === index ? { ...step, ...values } : step) });
  }
  function moveStep(index: number, direction: number) {
    if (!draft) return;
    const steps = [...draft.input.steps];
    const target = index + direction;
    if (target < 0 || target >= steps.length) return;
    [steps[index], steps[target]] = [steps[target], steps[index]];
    updateDraft({ steps });
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || locked || workingRef.current || missingDraft) return;
    workingRef.current = true; setWorking("save"); setDraftError("");
    let confirmed = false;
    try {
      const value = buildChainDraftInput(draft.input, models);
      await onSave(draft.id, value, () => {
        confirmed = true;
        if (draft.id === null) pendingSelection.current = { name: value.name, knownIds: chains.map((item) => item.id) };
        else setSelectedId(draft.id);
        setDraft(null);
      });
      if (!confirmed) setDraftError("The save was not confirmed. Refresh before saving again.");
    } catch (failure) {
      if (!isCancelled(failure)) setDraftError(confirmed ? "The chain was saved, but the list could not refresh." : safeMessage(failure));
    } finally { workingRef.current = false; setWorking(null); }
  }
  async function previewRun() {
    if (!selected || locked || workingRef.current) return;
    workingRef.current = true; setWorking("preview"); setRunError("");
    try { setPreview(await onPreview(selected.id, buildChainRunInput(input, imageId, variables))); }
    catch (failure) { if (!isCancelled(failure)) setRunError(safeMessage(failure)); }
    finally { workingRef.current = false; setWorking(null); }
  }
  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || draft || locked || workingRef.current || readiness.length || currentPreview?.issues.length) return;
    workingRef.current = true; setWorking("run"); setRunError("");
    try {
      const value = buildChainRunInput(input, imageId, variables);
      pending.current = chainRunSubmission(selected.id, value, pending.current);
      await onRun(selected.id, value, pending.current.key);
      pending.current = null;
    } catch (failure) {
      if (!isCancelled(failure)) setRunError(safeMessage(failure) + (pending.current ? " Retry with the same inputs to reuse this submission." : ""));
    } finally { workingRef.current = false; setWorking(null); }
  }

  return <div className="prompt-chains-workspace">
    <div className="prompt-chain-layout">
      <aside className="panel prompt-chain-browser" aria-label="Saved prompt chains">
        <div className="registry-heading"><div><h2>Your chains</h2><p>{chains.length} saved chains</p></div>
          <button className="button primary compact-button" type="button" disabled={locked || Boolean(draft)} onClick={beginNew}>New chain</button></div>
        <label htmlFor="chain-search">Search chains</label>
        <input id="chain-search" type="search" value={search} placeholder="Search chains…" disabled={locked}
          onChange={(event) => setSearch(event.target.value)} />
        <div className="prompt-chain-options">
          {visibleChains.map((chain) => <button key={chain.id} type="button"
            className={"prompt-chain-option " + (chain.id === selectedId && !draft ? "selected" : "")}
            aria-pressed={chain.id === selectedId && !draft} disabled={locked || Boolean(draft)}
            onClick={() => { if (selectedId !== chain.id) { setSelectedId(chain.id); setPreview(null); setRunError(""); } }}>
            <strong>{chain.name}</strong><span>{chain.steps.length} steps · Revision {chain.revision}</span>
            {chain.description && <span>{chain.description}</span>}
          </button>)}
        </div>
        {!visibleChains.length && <div className="empty-state prompt-chain-empty"><span aria-hidden="true">⌁</span>
          <h3>{chains.length ? "No matching chains" : "Build your first chain"}</h3>
          <p>{chains.length ? "Try another search." : "Create a chain with your own prompts and registered models."}</p></div>}
      </aside>

      <div className="prompt-chain-main">
        {draft ? <article className="panel form-panel chain-editor">
          <div className="registry-heading"><div><span className="eyebrow">CHAIN EDITOR</span><h2>{draft.id ? "Edit chain" : "New chain"}</h2>
            <p>Edits apply to future runs. Existing runs keep their saved version.</p></div></div>
          <form onSubmit={(event) => { void save(event); }} aria-busy={working === "save"}>
            <label htmlFor="chain-name">Chain name</label>
            <input id="chain-name" value={draft.input.name} required maxLength={160} disabled={locked}
              onChange={(event) => updateDraft({ name: event.target.value })} />
            <label htmlFor="chain-description">Description</label>
            <textarea id="chain-description" value={draft.input.description} maxLength={2000} disabled={locked} rows={2}
              onChange={(event) => updateDraft({ description: event.target.value })} />
            <ol className="prompt-chain-steps chain-editor-steps" aria-label="Steps in execution order">
              {draft.input.steps.map((step, index) => {
                const model = models.find((item) => item.id === step.modelId);
                const field = "chain-step-" + step.id;
                return <li className="prompt-chain-step" key={step.id}>
                  <div className="chain-editor-step-actions"><h3>Step {index + 1}</h3><div>
                    <button type="button" className="table-action" aria-label={"Move step " + (index + 1) + " up"}
                      disabled={locked || index === 0} onClick={() => moveStep(index, -1)}>Move up</button>
                    <button type="button" className="table-action" aria-label={"Move step " + (index + 1) + " down"}
                      disabled={locked || index === draft.input.steps.length - 1} onClick={() => moveStep(index, 1)}>Move down</button>
                    <button type="button" className="table-action" disabled={locked || draft.input.steps.length === 1}
                      onClick={() => updateDraft({ steps: draft.input.steps.filter((_, at) => at !== index) })}>Remove</button>
                  </div></div>
                  <label htmlFor={field + "-name"}>Step name</label>
                  <input id={field + "-name"} value={step.name} required maxLength={160} disabled={locked}
                    onChange={(event) => updateStep(index, { name: event.target.value })} />
                  <label htmlFor={field + "-model"}>Model</label>
                  <div className="select-wrap"><select id={field + "-model"} value={step.modelId || ""} required disabled={locked}
                    onChange={(event) => {
                      const nextModel = models.find((item) => item.id === Number(event.target.value));
                      updateStep(index, { modelId: Number(event.target.value), temperature: nextModel?.is_temperature_supported ? step.temperature : null });
                    }}>
                    <option value="">Choose a model</option>
                    {!model && step.modelId > 0 && <option value={step.modelId}>Unavailable model</option>}
                    {models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select></div>
                  <label htmlFor={field + "-purpose"}>Step purpose</label>
                  <div className="select-wrap"><select id={field + "-purpose"} value={step.purpose} disabled={locked}
                    onChange={(event) => updateStep(index, event.target.value === "image_description"
                      ? { purpose: "image_description", inputMode: "image", outputFormat: "text", descriptionPolicy: "if_missing" }
                      : { purpose: "general", descriptionPolicy: "always" })}>
                    <option value="general">General prompt</option><option value="image_description">Image description</option>
                  </select></div>
                  {step.purpose === "image_description" && <>
                    <label htmlFor={field + "-policy"}>Description reuse</label>
                    <div className="select-wrap"><select id={field + "-policy"} value={step.descriptionPolicy} disabled={locked}
                      onChange={(event) => updateStep(index, { descriptionPolicy: event.target.value as ChainStepDefinition["descriptionPolicy"] })}>
                      <option value="always">Always generate and cache</option><option value="if_missing">Generate only when missing</option>
                      <option value="saved_only">Use cached or saved description only</option>
                    </select></div>
                    <p className="field-help">Generated descriptions are cached in your workspace. The original image record stays unchanged.</p>
                  </>}
                  <div className="chain-editor-field-grid">
                    <div><label htmlFor={field + "-input"}>Input</label><div className="select-wrap">
                      <select id={field + "-input"} value={step.inputMode} disabled={locked || step.purpose === "image_description"}
                        onChange={(event) => updateStep(index, { inputMode: event.target.value as "text" | "image" })}>
                        <option value="text">Text</option><option value="image">Text and image</option>
                      </select></div></div>
                    <div><label htmlFor={field + "-output"}>Output</label><div className="select-wrap">
                      <select id={field + "-output"} value={step.outputFormat} disabled={locked || step.purpose === "image_description"}
                        onChange={(event) => updateStep(index, { outputFormat: event.target.value as "text" | "json" })}>
                        <option value="text">Text</option><option value="json">JSON</option>
                      </select></div></div>
                  </div>
                  {step.inputMode === "image" && <p className="field-help">Choose a model that supports image input.</p>}
                  <label htmlFor={field + "-system"}>System prompt</label>
                  <textarea id={field + "-system"} value={step.systemPrompt} maxLength={64000} rows={3} disabled={locked}
                    onChange={(event) => updateStep(index, { systemPrompt: event.target.value })} />
                  <label htmlFor={field + "-user"}>User prompt</label>
                  <textarea id={field + "-user"} value={step.userPrompt} maxLength={64000} rows={5} disabled={locked}
                    onChange={(event) => updateStep(index, { userPrompt: event.target.value })} />
                  <label htmlFor={field + "-temperature"}>Temperature {model && !model.is_temperature_supported ? "(not supported)" : "(optional)"}</label>
                  <input id={field + "-temperature"} type="number" min={0} max={2} step={0.1} value={step.temperature ?? ""}
                    disabled={locked || !model?.is_temperature_supported} placeholder="Provider default"
                    onChange={(event) => updateStep(index, { temperature: event.target.value === "" ? null : Number(event.target.value) })} />
                </li>;
              })}
            </ol>
            <button className="button secondary" type="button" disabled={locked || draft.input.steps.length >= 20}
              onClick={() => updateDraft({ steps: [...draft.input.steps, newStep(models, draft.input.steps.length)] })}>Add step</button>
            <p className="field-help">Steps run in the displayed order. References such as {"{{step:1}}"} refer to that order.</p>
            <InlineError text={missingDraft ? "This chain is no longer available. Cancel this edit and refresh." : draftError} />
            <div className="form-footer"><button className="button secondary" type="button" disabled={locked}
              onClick={() => { setDraft(null); setDraftError(""); }}>Cancel</button>
              <button className="button primary" type="submit" disabled={locked || missingDraft}>{working === "save" ? "Saving…" : "Save chain"}</button></div>
          </form>
        </article> : selected ? <>
          <article className="panel prompt-chain-overview">
            <div className="registry-heading"><div><span className="eyebrow">SAVED CHAIN</span><h2>{selected.name}</h2>
              <p>Revision {selected.revision} · {selected.steps.length} ordered steps</p></div>
              <div className="chain-heading-actions"><button className="button secondary" type="button" disabled={locked} onClick={() => edit(selected)}>Edit chain</button>
                <button className="button secondary" type="button" disabled={locked} onClick={() => edit(selected, true)}>Clone</button></div></div>
            {selected.description && <p>{selected.description}</p>}
            <ol className="prompt-chain-steps" aria-label="Steps in execution order">{selected.steps.map((step, index) => {
              const model = models.find((item) => item.id === step.modelId);
              const provider = providers.find((item) => item.id === model?.llm_provider_id);
              return <li className="prompt-chain-step" key={step.id}><div className="prompt-chain-step-heading">
                <span className="prompt-chain-step-number" aria-hidden="true">{index + 1}</span><div><h3>{step.name}</h3>
                  <p>{model?.name ?? "Unavailable model"} · {provider?.name ?? "Unavailable provider"}</p></div></div>
                <dl className="prompt-chain-step-meta"><div><dt>Input</dt><dd>{step.inputMode === "image" ? "Text and image" : "Text"}</dd></div>
                  <div><dt>Output</dt><dd>{step.outputFormat === "json" ? "JSON" : "Text"}</dd></div>
                  <div><dt>Temperature</dt><dd>{model?.is_temperature_supported ? step.temperature ?? "Provider default" : "Not supported"}</dd></div>
                  <div><dt>Purpose</dt><dd>{step.purpose === "image_description" ? "Image description" : "General prompt"}</dd></div></dl>
                {step.purpose === "image_description" && <p className="field-help">{step.descriptionPolicy === "always" ? "Always generate a description and cache it in your workspace."
                  : step.descriptionPolicy === "if_missing" ? "Generate only when no cached or saved description is available." : "Reuse the cached or saved description without a model call."}</p>}
                <details className="prompt-chain-prompts"><summary>View prompt templates for step {index + 1}</summary>
                  <h4>System prompt</h4><pre>{step.systemPrompt || "No system prompt"}</pre>
                  <h4>User prompt</h4><pre>{step.userPrompt || "No user prompt"}</pre></details>
              </li>;
            })}</ol>
          </article>
          <article className="panel form-panel prompt-chain-run">
            <div className="panel-heading"><span className="section-icon" aria-hidden="true">↗</span><div><h2>Run this chain</h2>
              <p>Use text, an existing image, and named variables.</p></div></div>
            <form onSubmit={(event) => { void run(event); }} aria-busy={working === "run" || submitting}>
              <label htmlFor="chain-run-input">Text input</label>
              <textarea id="chain-run-input" value={input} maxLength={60000} rows={4} disabled={locked}
                placeholder="Available to prompts as {{input}}" onChange={(event) => { setInput(event.target.value); changeRunInput(); }} />
              <label htmlFor="chain-run-image">Image ID (optional)</label>
              <input id="chain-run-image" value={imageId} maxLength={36} disabled={locked} spellCheck={false} placeholder="Existing image UUID"
                onChange={(event) => { setImageId(event.target.value); changeRunInput(); }} />
              <label htmlFor="chain-run-variables">Variables (JSON object)</label>
              <textarea id="chain-run-variables" value={variables} rows={3} maxLength={650000} disabled={locked} spellCheck={false}
                onChange={(event) => { setVariables(event.target.value); changeRunInput(); }} />
              <p className="field-help">For example, {"{\"tone\":\"dry\"}"} is available as {"{{var:tone}}"}. Use up to 32 variables, with names containing letters, numbers or underscores.</p>
              {readiness.length > 0 && <div className="prompt-chain-issues" role="status"><strong>Before running</strong>
                <ul>{readiness.map((issue) => <li key={issue}>{issue}</li>)}</ul><p>Preview can check whether an available description can be reused.</p></div>}
              <InlineError text={runError} />
              <div className="form-footer"><button className="button secondary" type="button" disabled={locked} onClick={() => { void previewRun(); }}>
                {working === "preview" ? "Previewing…" : "Preview inputs"}</button>
                <button className="button primary" type="submit" disabled={locked || readiness.length > 0 || Boolean(currentPreview?.issues.length)}>
                  {working === "run" || submitting ? "Submitting…" : "Run chain"}</button></div>
              <p className="field-help">Run chain calls real providers and stores the run and step outputs. Preview does not call a model.</p>
            </form>
            {currentPreview && <section className="chain-preview" aria-label="Chain input preview"><h3>Input preview</h3>
              {currentPreview.image && <><h4>Available image description</h4><pre>{currentPreview.image.description || "No cached or saved description"}</pre></>}
              {currentPreview.issues.length > 0 && <div className="prompt-chain-issues"><ul>{currentPreview.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul></div>}
              {currentPreview.steps.map((step, index) => <details key={step.id} className="prompt-chain-prompts"><summary>
                Step {index + 1}: {step.name}{step.willReuseDescription ? " · Reuses available description" : ""}</summary>
                <h4>System prompt preview</h4><pre>{step.systemPrompt || "No system prompt"}</pre><h4>User prompt preview</h4><pre>{step.userPrompt || "No user prompt"}</pre>
                {step.issues.map((issue) => <p className="field-help" key={issue}>{issue}</p>)}
              </details>)}</section>}
          </article>
        </> : <article className="panel empty-state"><span aria-hidden="true">⌁</span><h2>Create a prompt chain</h2>
          <p>Build an ordered sequence of prompts with your registered models.</p><button className="button primary" type="button" disabled={locked} onClick={beginNew}>Create chain</button></article>}
      </div>
    </div>
    <div className="helper-note prompt-chain-template-help"><span aria-hidden="true">ⓘ</span><p>
      Prompts can use <code>{"{{input}}"}</code>, <code>{"{{image_description}}"}</code>, <code>{"{{additional_context}}"}</code>,
      {" "}<code>{"{{previous}}"}</code>, <code>{"{{step:1}}"}</code> and <code>{"{{var:name}}"}</code>.
      Earlier outputs are included where referenced. Image-description steps have an explicit reuse policy.
    </p></div>
  </div>;
}
