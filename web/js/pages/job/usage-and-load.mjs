import { LineChart } from '../../components/chart.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { ListCard } from '../../components/list-card.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { UsageCost } from '../../components/usage-cost.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, num, pct, totalTokens } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often an active job's usage and samples reload. */
const ACTIVE_REFRESH_MS = 10_000;

/**
 * Token counts and cost of a job, and the split by model when it used several.
 *
 * @param {{ totals: any, byModel: any[] }} props - Totals and per-model rows of
 * GET /jobs/:id/usage
 * @returns {Markup} The key-value list
 */
const TokenTotals = ({ totals, byModel }) =>
  html`<${KeyValues}>
      <${Entry} term="Total">${num(totalTokens(totals))}<//>
      <${Entry} term="Input">${num(totals.inputTokens)}<//>
      <${Entry} term="Output">${num(totals.outputTokens)}<//>
      <${Entry} term="Cache read / write">
        ${num(totals.cacheReadTokens)} / ${num(totals.cacheWriteTokens)}
      <//>
      <${Entry} term="Reasoning">${num(totals.reasoningTokens)}<//>
      <${Entry} term="Cost"><${UsageCost} totals=${totals} /><//>
    <//>
    ${
      byModel.length > 1
        ? html`<${ListCard} title="By model" count=${byModel.length}
            ><ul class="bar-list small">
              ${byModel.map(row => html`<li>${row.key}: ${num(totalTokens(row))} tokens</li>`)}
            </ul><//
          >`
        : null
    }`;

/**
 * CPU and memory charts of a job's run.
 *
 * @param {{ points: any[], active: boolean }} props - Samples of
 * GET /jobs/:id/samples, oldest first, and whether the job is active
 * @returns {Markup} The charts and the latest figures
 */
const LoadCharts = ({ points, active }) => {
  if (points.length < 2) {
    return html`<p class="muted small">
      ${active ? 'Samples appear while the job runs.' : 'No samples were recorded.'}
    </p>`;
  }

  const last = points.at(-1);
  const x = points.map(point => point.at);

  return html`<div class="card-flow job-load">
    <${LineChart}
      x=${x}
      series=${[{ label: 'CPU %', values: points.map(point => point.cpuPct) }]}
      summary=${`CPU over the job's run, now ${pct(last?.cpuPct)}`}
      height="auto"
      format=${(/** @type {number} */ value) => `${value.toFixed(0)}%`}
    />
    <${LineChart}
      x=${x}
      series=${[{ label: 'RSS', values: points.map(point => point.rssBytes) }]}
      summary=${`Memory over the job's run, now ${bytes(last?.rssBytes)}`}
      height="auto"
      format=${bytes}
    />
    <p class="small muted">
      Now: ${pct(last?.cpuPct)} CPU · ${bytes(last?.rssBytes)}
      RSS${last?.diskBytes ? ` · ${bytes(last.diskBytes)} worktree` : ''}
    </p>
  </div>`;
};

/**
 * Token usage and CPU/memory of a job, reloaded while it is active.
 *
 * @param {{ jobId: string, active: boolean, running: boolean }} props - The job, and whether it
 * is active
 * @returns {Markup} The two cards
 */
export const UsageAndLoad = ({ jobId, active, running }) => {
  const id = encodeURIComponent(jobId);
  const intervalMs = active ? ACTIVE_REFRESH_MS : undefined;
  const usage = useResource(
    signal => api.get(`/jobs/${id}/usage`, { signal }),
    [jobId, active],
    { intervalMs, events: active ? ['job.*'] : undefined }
  );
  const samples = useResource(
    signal => api.get(`/jobs/${id}/samples?limit=720`, { signal }),
    [jobId, active],
    { intervalMs }
  );
  return html`<${UsageCards}
    usage=${usage}
    samples=${samples}
    active=${active}
    running=${running}
  />`;
};

/**
 * The job's usage and resource samples, including the wait for the first report.
 *
 * @param {{ usage: {data?: any, error?: Error | null}, samples: {data?: any, error?: Error | null}, active: boolean, running: boolean }} props - The two resources and job state
 * @returns {Markup} The cards
 */
export const UsageCards = ({ usage, samples, active, running }) => {
  const totals = usage.data?.totals;
  let tokens = null;
  if (totals?.records === 0) {
    tokens = html`<p class="muted small">
      ${active ? 'Waiting for the first usage report.' : 'The provider reported no token usage.'}
    </p>`;
  } else if (totals) {
    tokens = html`<${TokenTotals}
      totals=${totals}
      byModel=${usage.data?.byModel ?? []}
    />`;
  }

  let load = null;
  if (samples.data) {
    load = html`<${LoadCharts}
      points=${samples.data.samples ?? []}
      active=${active}
    />`;
  }

  return html`<div class="grid pair equal-cards">
    ${
      !tokens && !usage.error
        ? html`<${SkeletonCard}
            shape="table"
            columns=${2}
            rows=${6}
            label="Loading tokens"
          />`
        : html`<${Card}
            title="Tokens"
            actions=${running ? html`<span class="row small live-indicator open"><span class="live-dot" aria-hidden="true"></span>Live</span>` : null}
          >
            <${ErrorNotice} error=${usage.error} />
            ${tokens}
          <//>`
    }
    ${
      !load && !samples.error
        ? html`<${SkeletonCard}
            shape="charts"
            class="job-load"
            label="Loading CPU and memory"
          />`
        : html`<${Card} title="CPU and memory" class="job-load-card">
            <${ErrorNotice} error=${samples.error} />
            ${load}
          <//>`
    }
  </div>`;
};
