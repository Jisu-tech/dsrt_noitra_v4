"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { ByokCredentialManagementV1, DemoExecutionCompletionV1, DemoModelOptionsV1 } from "@noitra/contracts/v1";
import { DsrtIcon } from "@/components/icons/dsrt-icon";
import styles from "./demo-execution-panel.module.css";
import { MarkdownContent } from "./markdown-content";
import { ResponseActions } from "./response-actions";

type Mode = "work" | "war";
type ModelChoice = {
  credentialHandleId: string;
  providerKey: "groq";
  modelId: string;
  displayName: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  modelFactsUri: string;
  modelFactsObservedAtUtc: string;
  inputUsdPerMillionTokens: string;
  outputUsdPerMillionTokens: string;
  modelFactsObservationId: string;
};
type ProgressEvent = { type: "progress"; stage: string; label?: string; usage?: { inputTokens: number; outputTokens: number; latencyMs: number }; runId?: string; modelId?: string };

async function responseError(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object"
      && "message" in body.error && typeof body.error.message === "string") return body.error.message;
  } catch { /* use the endpoint-specific fallback */ }
  return `The request failed (${response.status}).`;
}

function formatCost(value: string): string {
  const amount = Number(value);
  return Number.isFinite(amount) ? `$${amount.toFixed(8)}` : "Unavailable";
}

export function DemoExecutionPanel({ workspaceId, mode }: { workspaceId: string; mode: Mode }) {
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(true);
  const [consented, setConsented] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [pending, setPending] = useState(false);
  const [stage, setStage] = useState("");
  const [stageHistory, setStageHistory] = useState<string[]>([]);
  const [result, setResult] = useState<ReturnType<typeof DemoExecutionCompletionV1.parse> | null>(null);
  const [error, setError] = useState("");
  const bytes = new TextEncoder().encode(prompt).byteLength;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      const response = await fetch(`/api/v1/workspaces/${workspaceId}/credentials`, {
        cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal,
      });
      if (!response.ok) throw new Error(await responseError(response));
      const management = ByokCredentialManagementV1.safeParse(await response.json());
      if (!management.success) throw new Error("Provider settings returned an invalid response.");
      const eligibleKeys = management.data.credentials.filter((item) => item.providerKey === "groq"
        && item.state === "active" && item.providerVerifiedAtUtc !== null
        && item.allowedDataClasses.includes("workspace_private"));
      const lists = await Promise.all(eligibleKeys.map(async (credential) => {
        const optionsResponse = await fetch(`/api/v1/workspaces/${workspaceId}/demo-executions?credentialHandleId=${encodeURIComponent(credential.credentialHandleId)}`, {
          cache: "no-store", headers: { Accept: "application/json" }, signal: controller.signal,
        });
        if (!optionsResponse.ok) return [] as ModelChoice[];
        const options = DemoModelOptionsV1.safeParse(await optionsResponse.json());
        if (!options.success || options.data.credentialHandleId !== credential.credentialHandleId) return [] as ModelChoice[];
        return options.data.models.map((item) => ({ credentialHandleId: credential.credentialHandleId,
          providerKey: options.data.providerKey, modelId: item.modelId, displayName: item.displayName,
          contextWindowTokens: item.contextWindowTokens, maxOutputTokens: item.maxOutputTokens,
          modelFactsUri: item.modelFactsUri, modelFactsObservedAtUtc: item.modelFactsObservedAtUtc,
          inputUsdPerMillionTokens: item.inputUsdPerMillionTokens,
          outputUsdPerMillionTokens: item.outputUsdPerMillionTokens,
          modelFactsObservationId: item.modelFactsObservationId }));
      }));
      if (controller.signal.aborted) return;
      const models = lists.flat();
      setChoices(models);
      setSelected((current) => models.some((item) => `${item.credentialHandleId}:${item.modelId}` === current)
        ? current : models.length === 1 ? `${models[0]!.credentialHandleId}:${models[0]!.modelId}` : "");
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Model options are unavailable.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [workspaceId]);

  const choice = useMemo(() => choices.find((item) => `${item.credentialHandleId}:${item.modelId}` === selected) ?? null,
    [choices, selected]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!choice || !consented || !prompt.trim() || bytes > 8192 || pending) return;
    setPending(true); setError(""); setStage("Request accepted by Noitra.");
    setStageHistory(["Request accepted by Noitra."]); setResult(null);
    try {
      const response = await fetch(`/api/v1/workspaces/${workspaceId}/demo-executions`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        cache: "no-store", body: JSON.stringify({ schemaVersion: 1, mode,
          credentialHandleId: choice.credentialHandleId, modelId: choice.modelId, prompt }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        throw new Error("The Noitra run service returned an unexpected response.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let receivedResult = false;
      const consume = (block: string) => {
        const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
        if (!dataLine) return;
        const event: unknown = JSON.parse(dataLine.slice(6));
        if (!event || typeof event !== "object" || !("type" in event)) return;
        if (event.type === "progress") {
          const progress = event as ProgressEvent;
          const label = progress.label ?? (progress.stage === "accepted" ? `Accepted · ${progress.modelId ?? choice.modelId}` : progress.stage);
          setStage(label);
          setStageHistory((current) => [...current, label]);
        } else if (event.type === "result" && "result" in event) {
          const parsed = DemoExecutionCompletionV1.safeParse(event.result);
          if (!parsed.success) throw new Error("The recorded execution result did not match the supported schema.");
          receivedResult = true;
          setResult(parsed.data);
          setStage("Execution and usage record saved.");
          setStageHistory((current) => [...current, "Execution and usage record saved."]);
        } else if (event.type === "error" && "message" in event && typeof event.message === "string") {
          throw new Error(event.message);
        }
      };
      while (true) {
        const part = await reader.read();
        buffer += decoder.decode(part.value ?? new Uint8Array(), { stream: !part.done });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          consume(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
        }
        if (part.done) break;
      }
      if (!receivedResult) throw new Error("The provider stream ended without a saved result.");
      setPrompt("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The provider execution did not complete."); }
    finally { setPending(false); }
  }

  const rawTokens = result?.raw ? result.raw.inputTokens + result.raw.outputTokens : null;
  const amplifiedTokens = result ? result.amplified.inputTokens + result.amplified.outputTokens : null;
  return <section className={styles.panel} aria-label={mode === "war" ? "Raw versus amplified run" : "Noitra amplification run"}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}><DsrtIcon name="activity" size={16} />NOITRA N4 <span>·</span> LIVE RUN</p>
        <h1>{mode === "war" ? "Compare Raw and Amplified" : "Amplify a task"}</h1>
        <p>{mode === "war" ? "The same prompt goes to the selected Groq model twice: once Raw, then with Noitra N4 amplification." : "Run a task through Noitra N4 amplification with your selected Groq model."}</p>
      </div>
      <span className={styles.mode}><DsrtIcon name={mode === "war" ? "war" : "work"} size={16} />{mode === "war" ? "WAR MODE" : "WORK MODE"}</span>
    </header>

    <div className={styles.callout}>
      <DsrtIcon name="info" size={18} />
      <div><strong>Owner-scoped live execution</strong>
        <span>Prompts go to Groq using your saved key. War Mode sends two requests. Token usage comes from provider receipts; cost is estimated from captured Groq price facts and may differ from your invoice.</span>
      </div>
    </div>

    <form className={styles.form} onSubmit={(event) => void submit(event)}>
      <label>Provider model
        <select value={selected} disabled={loading || pending || choices.length === 0} onChange={(event) => setSelected(event.currentTarget.value)}>
          <option value="">{loading ? "Loading verified account models…" : "Choose an evidence-backed model"}</option>
          {choices.map((item) => <option key={`${item.credentialHandleId}:${item.modelId}`} value={`${item.credentialHandleId}:${item.modelId}`}>
            Groq · {item.displayName} ({item.modelId}) · key …{item.credentialHandleId.slice(-6)}
          </option>)}
        </select>
      </label>
      {choice && <p className={styles.modelNote}>Fresh model facts · context {choice.contextWindowTokens.toLocaleString()} · output cap {Math.min(choice.maxOutputTokens,768).toLocaleString()} · <a href={choice.modelFactsUri} target="_blank" rel="noreferrer">source</a></p>}
      {loading ? <p className={styles.muted}>Loading saved keys and selected model evidence…</p>
        : choices.length === 0 ? <div className={styles.empty} role="status">No eligible Groq model is available for a live run. Review a listed model in Provider keys, then refresh after its source checks complete.<p><Link href={`/workspaces/${workspaceId}/settings/credentials`}>Open Provider keys</Link></p></div> : null}
      <label htmlFor={`demo-prompt-${mode}`}>Task</label>
      <textarea id={`demo-prompt-${mode}`} value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)}
        placeholder="Describe a task. Use a real prompt you can compare." maxLength={8192} disabled={pending} />
      <div className={styles.formFooter}><span>{bytes.toLocaleString()} / 8,192 UTF-8 bytes</span>
        <button type="submit" disabled={!choice || !consented || pending || !prompt.trim() || bytes > 8192}>
          {pending ? "Running…" : mode === "war" ? "Run Raw vs Amplified" : "Run Amplified"}
        </button>
      </div>
      <label className={styles.consent}><input type="checkbox" checked={consented} onChange={(event) => setConsented(event.currentTarget.checked)} disabled={pending} />
        <span>I approve sending this prompt to Groq with my saved key{mode === "war" ? " for both Raw and Amplified requests" : " for the Amplified request"}.</span>
      </label>
    </form>

    {pending && <section className={styles.progress} aria-live="polite" aria-label="Observed execution stages">
      <div className={styles.progressHeader}><strong><DsrtIcon name="activity" size={16} />Run activity</strong><span>{stage}</span></div>
      <ol>{stageHistory.map((item,index) => <li key={`${index}:${item}`}>{item}</li>)}</ol>
    </section>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {result && <section className={styles.results} aria-label="Recorded provider results">
      <div className={styles.resultHeader}><div><strong>{mode === "war" ? "Paired run complete" : "Amplified run complete"}</strong>
        <span>{result.providerKey} · {result.requestedModelId} · run {result.runId}</span></div>
        <a href={choice?.modelFactsUri} target="_blank" rel="noreferrer">Model price source</a>
      </div>
      <div className={styles.metrics}>
        {result.raw && <div><span>Raw tokens</span><strong>{rawTokens?.toLocaleString()}</strong><small>{result.raw.inputTokens.toLocaleString()} in · {result.raw.outputTokens.toLocaleString()} out</small></div>}
        <div><span>Amplified tokens</span><strong>{amplifiedTokens?.toLocaleString()}</strong><small>{result.amplified.inputTokens.toLocaleString()} in · {result.amplified.outputTokens.toLocaleString()} out</small></div>
        {result.raw && <div><span>Token delta (Amplified − Raw)</span><strong>{(amplifiedTokens! - rawTokens!).toLocaleString()}</strong><small>Provider-reported usage</small></div>}
        <div><span>Estimated provider cost</span><strong>{formatCost(result.totalEstimatedCostUsd)}</strong><small>Not an invoice amount</small></div>
        {result.raw && <div><span>Raw / Amplified latency</span><strong>{result.raw.latencyMs.toLocaleString()} / {result.amplified.latencyMs.toLocaleString()} ms</strong><small>Observed request duration</small></div>}
      </div>
      {result.raw && <div className={styles.outputs}>
        <article><div className={styles.outputLabel}>RAW · GROQ RESPONSE</div><MarkdownContent content={result.raw.output} /><ResponseActions text={result.raw.output} fileName={`noitra-raw-${result.runId}`} /></article>
        <article><div className={styles.outputLabel}>NOITRA N4 · AMPLIFIED</div><MarkdownContent content={result.amplified.output} /><ResponseActions text={result.amplified.output} fileName={`noitra-amplified-${result.runId}`} /></article>
      </div>}
      {!result.raw && <article className={styles.workOutput}><div className={styles.outputLabel}>NOITRA N4 · AMPLIFIED</div><MarkdownContent content={result.amplified.output} /><ResponseActions text={result.amplified.output} fileName={`noitra-amplified-${result.runId}`} /></article>}
      <details className={styles.evidence}><summary>Run evidence and usage</summary>
        <p>{result.costBasis}</p><p>Model facts observation: {result.modelFactsObservationId}<br/>Endpoint facts observation: {result.endpointFactsObservationId}</p>
        <p>No independent quality grade or validated savings result is included. {result.raw ? "Compare both outputs above." : "Review the amplified output above."}</p>
      </details>
    </section>}
    <footer className={styles.footer}><Link href={`/workspaces/${workspaceId}/settings/credentials`}>Provider keys</Link><span>·</span><span>Live access is limited to this owner and workspace. General production model access is not yet released.</span></footer>
  </section>;
}
