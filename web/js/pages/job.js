import { useEffect, useRef, useState } from "preact/hooks";

import { LineChart } from "../components/chart.js";
import { JobActions } from "../components/job-actions.js";
import { Card, CheckField, ErrorNotice, Loading, PageHeader, StateBadge, Tabs, Time } from "../components/ui.js";
import { api, ApiError } from "../lib/api.js";
import { ACTIVE_STATES } from "../lib/constants.js";
import { bytes, dateTime, duration, num, pct, totalTokens, usd } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href } from "../lib/router.js";

const MAX_LOG_CHARS = 400_000;

/**
 * Tail of a job file. While the job is active it follows over SSE (`?follow=1`), otherwise it is fetched once.
 * @param {{ jobId: string, kind: 'output' | 'log', active: boolean }} props
 */
function LogView({ jobId, kind, active }) {
  const [text, setText] = useState("");
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [streaming, setStreaming] = useState(false);
  const [autoscroll, setAutoscroll] = useState(true);
  const [resumed, setResumed] = useState(0);
  const box = useRef(/** @type {HTMLPreElement | null} */ (null));

  useEffect(() => {
    setText("");
    setError(null);
    const id = encodeURIComponent(jobId);
    if (!active) {
      const controller = new AbortController();
      const load =
        kind === "output"
          ? api.get(`/jobs/${id}/output?tail=1000`, { signal: controller.signal })
          : api.get(`/jobs/${id}/log?tail=1000`, { signal: controller.signal });
      load
        .then((result) => setText(typeof result === "string" ? result : ""))
        .catch((caught) => {
          if (!controller.signal.aborted) setError(/** @type {Error} */ (caught));
        });
      return () => controller.abort();
    }
    const stream =
      kind === "output"
        ? api.stream(`/jobs/${id}/output?tail=500&follow=1`)
        : api.stream(`/jobs/${id}/log?tail=500&follow=1`);
    setStreaming(true);
    stream.addEventListener("chunk", (/** @type {MessageEvent} */ event) => {
      const chunk = JSON.parse(event.data).text ?? "";
      setText((current) => {
        const next = current + chunk;
        return next.length > MAX_LOG_CHARS ? next.slice(next.length - MAX_LOG_CHARS) : next;
      });
    });
    stream.addEventListener("end", () => {
      setStreaming(false);
      stream.close();
    });
    stream.addEventListener("error", () => {
      if (stream.readyState === EventSource.CLOSED) setStreaming(false);
    });
    // Same reason as in live.js: a page in the back/forward cache must not hold a connection.
    const hide = () => stream.close();
    const show = (/** @type {PageTransitionEvent} */ event) => {
      if (event.persisted) setResumed((count) => count + 1);
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      stream.close();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [jobId, kind, active, resumed]);

  useEffect(() => {
    if (autoscroll && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text, autoscroll]);

  return html`<div class="stack">
    <div class="row between">
      <span class="muted small" role="status"
        >${streaming ? "Following live…" : active ? "Connecting…" : "Last 1000 lines"}</span
      >
      <${CheckField} label="Keep scrolled to the end" checked=${autoscroll} onChange=${setAutoscroll} />
    </div>
    <${ErrorNotice} error=${error} />
    <pre class="log tall" ref=${box} tabindex="0" aria-label=${kind === "output" ? "Agent output" : "Agent stderr"}>
${text || (error ? "" : "(empty)")}</pre>
  </div>`;
}

/** @param {{ jobId: string, finished: boolean }} props */
function ResultView({ jobId, finished }) {
  const result = useResource(
    async (signal) => {
      try {
        return await api.get(`/jobs/${encodeURIComponent(jobId)}/result`, { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    [jobId, finished],
  );
  if (result.loading) return html`<${Loading} />`;
  if (result.error) return html`<${ErrorNotice} error=${result.error} retry=${result.reload} />`;
  if (!result.data) return html`<p class="muted">No result yet: the agent writes it when it finishes.</p>`;
  return html`<pre class="prose card" tabindex="0">${String(result.data)}</pre>`;
}

/** @param {{ jobId: string, active: boolean }} props */
function UsageAndLoad({ jobId, active }) {
  const id = encodeURIComponent(jobId);
  const usage = useResource((signal) => api.get(`/jobs/${id}/usage`, { signal }), [jobId], {
    intervalMs: active ? 15_000 : undefined,
  });
  const samples = useResource((signal) => api.get(`/jobs/${id}/samples?limit=720`, { signal }), [jobId], {
    intervalMs: active ? 15_000 : undefined,
  });
  const totals = /** @type {any} */ (usage.data)?.totals;
  const byModel = /** @type {any[]} */ (/** @type {any} */ (usage.data)?.byModel ?? []);
  const points = /** @type {any[]} */ (/** @type {any} */ (samples.data)?.samples ?? []);
  const last = points.at(-1);

  return html`<div class="grid wide">
    <${Card} title="Tokens">
      <${ErrorNotice} error=${usage.error} />
      ${
        totals
          ? html`<dl class="kv">
                <dt>Total</dt>
                <dd>${num(totalTokens(totals))}</dd>
                <dt>Input</dt>
                <dd>${num(totals.inputTokens)}</dd>
                <dt>Output</dt>
                <dd>${num(totals.outputTokens)}</dd>
                <dt>Cache read / write</dt>
                <dd>${num(totals.cacheReadTokens)} / ${num(totals.cacheWriteTokens)}</dd>
                <dt>Reasoning</dt>
                <dd>${num(totals.reasoningTokens)}</dd>
                <dt>Cost</dt>
                <dd>${usd(totals.costUsd)}</dd>
              </dl>
              ${
                byModel.length > 1
                  ? html`<ul class="bar-list small">
                      ${byModel.map((row) => html`<li>${row.key}: ${num(totalTokens(row))} tokens</li>`)}
                    </ul>`
                  : null
              }`
          : html`<${Loading} />`
      }
    <//>
    <${Card} title="CPU and memory">
      <${ErrorNotice} error=${samples.error} />
      ${
        points.length < 2
          ? html`<p class="muted small">Samples appear while the job runs.</p>`
          : html`<${LineChart}
                x=${points.map((point) => point.at)}
                series=${[{ label: "CPU %", values: points.map((point) => point.cpuPct) }]}
                summary=${`CPU over the job's run, now ${pct(last?.cpuPct)}`}
                height=${90}
                format=${(/** @type {number} */ value) => `${value.toFixed(0)}%`}
              />
              <${LineChart}
                x=${points.map((point) => point.at)}
                series=${[{ label: "RSS", values: points.map((point) => point.rssBytes) }]}
                summary=${`Memory over the job's run, now ${bytes(last?.rssBytes)}`}
                height=${90}
                format=${(/** @type {number} */ value) => bytes(value)}
              />
              <p class="small muted">
                Now: ${pct(last?.cpuPct)} CPU · ${bytes(last?.rssBytes)}
                RSS${last?.diskBytes ? ` · ${bytes(last.diskBytes)} worktree` : ""}
              </p>`
      }
    <//>
  </div>`;
}

/** @param {{ id: string }} props */
function ProjectName({ id }) {
  const project = useResource((signal) => api.get(`/projects/${encodeURIComponent(id)}`, { signal }), [id]);
  return html`${/** @type {any} */ (project.data)?.name ?? id}`;
}

/** @param {{ id: string }} props */
export function JobPage({ id }) {
  const job = useResource((signal) => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }), [id], {
    events: ["job.*"],
  });
  const [tab, setTab] = useState("output");
  const data = /** @type {any} */ (job.data);

  if (job.loading) return html`<${PageHeader} title="Job" /><${Loading} />`;
  if (!data) return html`<${PageHeader} title="Job" /><${ErrorNotice} error=${job.error} retry=${job.reload} />`;

  const active = ACTIVE_STATES.includes(data.state);
  const finished = ["succeeded", "failed", "cancelled", "parked"].includes(data.state);
  const ran = data.startedAt ? (data.finishedAt ?? Date.now()) - data.startedAt : null;

  return html`<${PageHeader}
      title=${data.title}
      description=${html`<a href=${href("/queue")}>Queue</a> › <code>${data.id}</code>`}
    >
      <${StateBadge} state=${data.state} />
      <${JobActions} job=${data} reload=${job.reload} />
    <//>
    <div class="stack">
      ${
        data.error
          ? html`<div class="notice danger" role="status">
              <strong>Last error</strong>
              <p>${data.error}</p>
            </div>`
          : null
      }
      <div class="grid wide">
        <${Card} title="Details">
          <dl class="kv">
            <dt>Project</dt>
            <dd><${ProjectName} id=${data.projectId} /></dd>
            <dt>Kind</dt>
            <dd>
              ${data.kind}${data.parentId ? html` of <a href=${href(`/jobs/${data.parentId}`)}>${data.parentId}</a>` : null}
            </dd>
            <dt>Agent</dt>
            <dd>
              ${data.provider}${data.model ? ` · ${data.model}` : ""}${data.accountId ? ` · ${data.accountId}` : ""}
            </dd>
            <dt>Mode</dt>
            <dd>${data.mode === "ro" ? "read-only" : "read-write"}</dd>
            <dt>Branch</dt>
            <dd>
              ${data.branch ? html`<code>${data.branch}</code>` : "—"}${data.baseRef ? html` from <code>${data.baseRef}</code>` : null}
            </dd>
            ${
              data.metadata?.worktree
                ? html`<dt>Worktree</dt>
                    <dd><code>${data.metadata.worktree}</code></dd>`
                : null
            }
            <dt>Node</dt>
            <dd>${data.leaseNode ?? data.nodeAffinity ?? "—"}${data.pid ? ` · pid ${data.pid}` : ""}</dd>
            <dt>Priority</dt>
            <dd>${data.priority}${data.position ? ` · #${data.position} in queue` : ""}</dd>
            <dt>Attempts</dt>
            <dd>${data.attempts} of ${data.maxAttempts}</dd>
            ${
              data.labels?.length
                ? html`<dt>Labels</dt>
                    <dd>${data.labels.join(", ")}</dd>`
                : null
            }
          </dl>
        <//>
        <${Card} title="Timeline">
          <dl class="kv">
            <dt>Created</dt>
            <dd>${dateTime(data.createdAt)} by ${data.createdBy}</dd>
            <dt>Started</dt>
            <dd>${data.startedAt ? html`<${Time} at=${data.startedAt} />` : "—"}</dd>
            <dt>Finished</dt>
            <dd>${data.finishedAt ? html`<${Time} at=${data.finishedAt} />` : "—"}</dd>
            <dt>Run time</dt>
            <dd>${duration(ran)}</dd>
            ${
              data.exitCode !== null
                ? html`<dt>Exit code</dt>
                    <dd>${data.exitCode}</dd>`
                : null
            }
            ${
              data.availableAt && data.state === "queued"
                ? html`<dt>Retry after</dt>
                    <dd><${Time} at=${data.availableAt} /></dd>`
                : null
            }
          </dl>
          ${
            data.resultSummary
              ? html`<hr />
                  <p class="prose small">${data.resultSummary}</p>`
              : null
          }
        <//>
      </div>
      <details class="card">
        <summary>Prompt</summary>
        <pre class="prose small">${data.prompt}</pre>
      </details>
      <${UsageAndLoad} jobId=${data.id} active=${active} />
      <section class="card" aria-label="Logs and result">
        <${Tabs}
          label="Job files"
          value=${tab}
          onChange=${setTab}
          tabs=${[
            { id: "output", label: "Output" },
            { id: "log", label: "Stderr" },
            { id: "result", label: "Result" },
          ]}
        />
        <div role="tabpanel" id=${`panel-${tab}`} aria-labelledby=${`tab-${tab}`}>
          ${
            tab === "result"
              ? html`<${ResultView} jobId=${data.id} finished=${finished} />`
              : html`<${LogView} jobId=${data.id} kind=${tab} active=${active} />`
          }
        </div>
      </section>
    </div>`;
}
