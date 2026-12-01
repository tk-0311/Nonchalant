"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { InlineError } from "./components";
import { isCancelled, safeMessage } from "./types";
import type { CaptionGenerationInput, Model, PromptChain, Provider } from "./types";

export interface PromptChainsProps {
  chains: PromptChain[];
  models: Model[];
  providers: Provider[];
  busy: boolean;
  submitting?: boolean;
  onRun: (input: CaptionGenerationInput, idempotencyKey: string) => Promise<void>;
}

type ImageMode = "image" | "set";
interface ChainSubmission { serialized: string; key: string }
const IMAGE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function positiveId(value: string, label: string): number {
  const trimmed = value.trim();
  const number = Number(trimmed);
  if (!/^[1-9][0-9]*$/.test(trimmed) || !Number.isSafeInteger(number))
    throw new Error(`Enter a valid ${label} using a positive whole number.`);
  return number;
}

export function buildCaptionChainInput(
  chain: PromptChain,
  study: string,
  mode: ImageMode,
  target: string,
): CaptionGenerationInput {
  const studyId = positiveId(study, "study ID");
  const humorFlavorSlug = chain.slug.trim();
  if (!humorFlavorSlug || humorFlavorSlug.length > 120)
    throw new Error("This humor flavor has no usable slug. Update it in Chucklesome before running.");
  if (mode === "set")
    return { studyId, humorFlavorSlug, studyImageSetId: positiveId(target, "image set ID") };
  const imageId = target.trim();
  if (!IMAGE_UUID.test(imageId))
    throw new Error("Enter a valid image UUID from the existing image record.");
  return { studyId, humorFlavorSlug, imageId: imageId.toLowerCase() };
}

export function promptChainReadiness(
  chain: PromptChain,
  models: Model[],
  providers: Provider[],
): string[] {
  const issues = new Set(chain.issues);
  if (!chain.steps.length) issues.add("This humor flavor has no prompt steps.");
  for (const step of chain.steps) {
    for (const issue of step.issues) issues.add(issue);
    const model = models.find((item) => item.id === step.modelId);
    if (!model) {
      issues.add(`Step ${step.id} needs an available model in Model Registry.`);
      continue;
    }
    const provider = providers.find((item) => item.id === model.llm_provider_id);
    if (!provider) {
      issues.add(`${model.name} needs an available provider in Model Registry.`);
      continue;
    }
    if (!provider.api_adapter || (provider.api_adapter === "openai_compatible" && !provider.api_base_url))
      issues.add(`Configure ${provider.name}’s API settings in Model Registry.`);
    else if (!provider.connection?.hasKey)
      issues.add(`Add ${provider.name}’s API key in Connections.`);
    else if (provider.connection.needsKeyUpdate || provider.connection.adapter !== provider.api_adapter ||
      (provider.connection.baseUrl ?? null) !== (provider.api_base_url ?? null))
      issues.add(`Update ${provider.name}’s key in Connections for its current API settings.`);
  }
  return [...issues];
}

export function captionChainSubmission(
  input: CaptionGenerationInput,
  previous: ChainSubmission | null,
  createKey: () => string = () => crypto.randomUUID(),
): ChainSubmission {
  const serialized = JSON.stringify(input);
  return previous?.serialized === serialized ? previous : { serialized, key: createKey() };
}

export function PromptChains({ chains, models, providers, busy, submitting = false, onRun }: PromptChainsProps) {
  const [selectedId, setSelectedId] = useState<number | null>(() => chains[0]?.id ?? null);
  const [search, setSearch] = useState("");
  const [studyId, setStudyId] = useState("");
  const [imageMode, setImageMode] = useState<ImageMode>("image");
  const [imageId, setImageId] = useState("");
  const [imageSetId, setImageSetId] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const submittingRef = useRef(false);
  const pending = useRef<ChainSubmission | null>(null);
  const locked = busy || sending || submitting;
  const selected = chains.find((chain) => chain.id === selectedId);
  const readiness = selected ? promptChainReadiness(selected, models, providers) : [];
  const query = search.trim().toLowerCase();
  const visibleChains = useMemo(() => chains.filter((chain) =>
    `${chain.id} ${chain.slug} ${chain.steps.map((step) => models.find((model) => model.id === step.modelId)?.name ?? "").join(" ")}`
      .toLowerCase().includes(query),
  ), [chains, models, query]);

  useEffect(() => {
    if (selectedId !== null && chains.some((chain) => chain.id === selectedId)) return;
    setSelectedId(chains[0]?.id ?? null);
    pending.current = null;
    setError("");
  }, [chains, selectedId]);

  function changed() {
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || submittingRef.current) return;
    if (!selected) {
      setError("Choose a prompt chain before running.");
      return;
    }
    if (readiness.length) {
      setError("Resolve the chain’s setup issues before running.");
      return;
    }
    submittingRef.current = true;
    setSending(true);
    setError("");
    try {
      const input = buildCaptionChainInput(selected, studyId, imageMode, imageMode === "image" ? imageId : imageSetId);
      pending.current = captionChainSubmission(input, pending.current);
      await onRun(input, pending.current.key);
      pending.current = null;
    } catch (failure) {
      if (!isCancelled(failure)) setError(`${safeMessage(failure)}${pending.current
        ? " Retry with the same inputs to reuse this submission."
        : ""}`);
    } finally {
      submittingRef.current = false;
      setSending(false);
    }
  }

  return <div className="prompt-chains-workspace">
    <div className="prompt-chain-layout">
      <aside className="panel prompt-chain-browser" aria-label="Available prompt chains">
        <div className="registry-heading"><div><h2>Humor flavors</h2>
          <p>{query ? `${visibleChains.length} of ${chains.length} flavors match` : `${chains.length} humor flavors`}</p></div></div>
        <label htmlFor="chain-search">Search chains</label>
        <input id="chain-search" type="search" value={search} placeholder="Search a flavor or model…"
          disabled={locked} onChange={(event) => setSearch(event.target.value)} />
        <div className="prompt-chain-options" aria-label="Choose a humor flavor">
          {visibleChains.map((chain) => <button key={chain.id} type="button"
            className={`prompt-chain-option ${chain.id === selectedId ? "selected" : ""}`}
            aria-pressed={chain.id === selectedId} aria-controls="selected-prompt-chain" disabled={locked}
            onClick={() => { if (selectedId !== chain.id) { changed(); setSelectedId(chain.id); } }}>
            <strong>{chain.slug}</strong>
            <span>ID {chain.id} · {chain.steps.length} {chain.steps.length === 1 ? "step" : "steps"}</span>
            <span>{chain.captionCount} {chain.captionCount === 1 ? "caption" : "captions"} per image{chain.inMix ? " · In humor mix" : ""}</span>
          </button>)}
        </div>
        {!visibleChains.length && <div className="empty-state prompt-chain-empty">
          <span aria-hidden="true">⌁</span><h3>{chains.length ? "No matching chains" : "No prompt chains yet"}</h3>
          <p>{chains.length ? "Try another flavor or model name." : "Create a Humor Flavor and its steps in Chucklesome, then refresh this workspace."}</p>
        </div>}
      </aside>

      <div id="selected-prompt-chain" className="prompt-chain-main" aria-label="Selected prompt chain">
        {selected ? <>
          <article className="panel prompt-chain-overview">
            <div className="registry-heading"><div><span className="eyebrow">CHAIN RECIPE</span>
              <h2>{selected.slug}</h2><p>ID {selected.id} · {selected.steps.length} ordered steps · {selected.captionCount} captions per image</p></div></div>
            <p className="field-help">These are the saved steps from Chucklesome’s Humor Flavors. Each step uses its registered model and provider connection.</p>
            {readiness.length > 0 && <div className="prompt-chain-issues" role="status">
              <strong>Before running this chain</strong><ul>{readiness.map((issue) => <li key={issue}>{issue}</li>)}</ul>
            </div>}
            <ol className="prompt-chain-steps" aria-label="Steps in execution order">
              {selected.steps.map((step, index) => {
                const model = models.find((item) => item.id === step.modelId);
                const provider = providers.find((item) => item.id === model?.llm_provider_id);
                return <li key={step.id} className="prompt-chain-step">
                  <div className="prompt-chain-step-heading"><span className="prompt-chain-step-number" aria-hidden="true">{index + 1}</span>
                    <div><h3>Step {index + 1} · {model?.name ?? "Unavailable model"}</h3>
                      <p>ID {step.id} · {provider?.name ?? "Unavailable provider"}{model ? ` · ${model.provider_model_id}` : ""}</p></div></div>
                  <dl className="prompt-chain-step-meta">
                    <div><dt>Step type</dt><dd>{step.stepType || "Unknown"}</dd></div>
                    <div><dt>Input</dt><dd>{step.inputType || "Unknown"}</dd></div>
                    <div><dt>Output</dt><dd>{step.outputType || "Unknown"}</dd></div>
                    <div><dt>Temperature</dt><dd>{model?.is_temperature_supported
                      ? step.temperature ?? "Provider default" : "Not supported"}</dd></div>
                  </dl>
                  {step.hidden && <p className="field-help">Hidden in Chucklesome’s display; this step still runs.</p>}
                  <details className="prompt-chain-prompts"><summary>View prompt templates for step {index + 1}</summary>
                    <h4>System prompt</h4><pre>{step.systemPrompt || "No system prompt"}</pre>
                    <h4>User prompt</h4><pre>{step.userPrompt || "No user prompt"}</pre>
                  </details>
                </li>;
              })}
            </ol>
          </article>

          <article className="panel form-panel prompt-chain-run">
            <div className="panel-heading"><span className="section-icon" aria-hidden="true">↗</span>
              <div><h2>Run this chain</h2><p>Use an existing study and image record.</p></div></div>
            <form onSubmit={(event) => { void submit(event); }} aria-busy={sending || submitting}>
              <label htmlFor="chain-study-id">Study ID</label>
              <input id="chain-study-id" type="text" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={16}
                value={studyId} required disabled={locked} placeholder="Existing study ID"
                onChange={(event) => { changed(); setStudyId(event.target.value); }} />
              <label htmlFor="chain-image-mode">Images to process</label>
              <div className="select-wrap"><select id="chain-image-mode" value={imageMode} disabled={locked}
                onChange={(event) => { changed(); setImageMode(event.target.value as ImageMode); }}>
                <option value="image">Single image</option><option value="set">Image set</option>
              </select></div>
              {imageMode === "image" ? <>
                <label htmlFor="chain-image-id">Image ID</label>
                <input id="chain-image-id" type="text" value={imageId} maxLength={36} required spellCheck={false}
                  disabled={locked} placeholder="Image UUID from Chucklesome"
                  onChange={(event) => { changed(); setImageId(event.target.value); }} />
              </> : <>
                <label htmlFor="chain-image-set-id">Image set ID</label>
                <input id="chain-image-set-id" type="text" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={16}
                  value={imageSetId} required disabled={locked} placeholder="Existing image set ID"
                  onChange={(event) => { changed(); setImageSetId(event.target.value); }} />
                <p className="field-help">Run this chain on every image in the set, up to 40 images per job.</p>
              </>}
              <p className="field-help">The study and image records must be accessible to your signed-in account.</p>
              <InlineError text={error} />
              <div className="form-footer"><span className="field-help">Calls real providers and saves private captions to the study.</span>
                <button className="button primary" type="submit" disabled={locked || readiness.length > 0}
                  aria-busy={sending || submitting}>{sending || submitting ? "Submitting…" : "Run caption chain"}</button></div>
            </form>
          </article>
        </> : <article className="panel empty-state"><span aria-hidden="true">⌁</span>
          <h2>Choose a prompt chain</h2><p>Select a humor flavor to inspect its steps and run a caption job.</p></article>}
      </div>
    </div>
    <div className="helper-note prompt-chain-template-help"><span aria-hidden="true">ⓘ</span><p>
      Prompts can use <code>{"{{image_description}}"}</code>, <code>{"{{additional_context}}"}</code>, <code>{"{{previous}}"}</code> and <code>{"{{step:1}}"}</code>.
      {" "}Descriptions come from the saved image record. A missing description is empty; it does not start a separate description chain.
      {" "}Earlier outputs are included only where the prompt references them.
    </p></div>
  </div>;
}
