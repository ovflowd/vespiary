import { LineChart } from '../../components/chart.mjs';
import { Entry, KeyValues } from '../../components/key-values.mjs';
import { Card, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, num, pct, totalTokens, usd } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** How often an active job's usage and samples reload. */
const ACTIVE_REFRESH_MS = 15_000;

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
      <${Entry} term="Cost">${usd(totals.costUsd)}<//>
    <//>
    ${
      byModel.length > 1
        ? html`<ul class="bar-list small">
            ${byModel.map(row => html`<li>${row.key}: ${num(totalTokens(row))} tokens</li>`)}
          </ul>`
        : null
    }`;

/**
 * CPU and memory charts of a job's run.
 *
 * @param {{ points: any[], active: boolean }} props - Samples of
 * GET /jobs/:id/samples, oldest first, and whether the job is active
 * @returns {Markup} The charts and the latest figures
 */
export const LoadCharts = ({ points, active }) => {
  if (points.length < 2) {
    return html`<p class="muted small">
      ${active ? 'Samples appear while the job runs.' : 'No samples were recorded.'}
    </p>`;
  }

  const last = points.at(-1);
  const x = points.map(point => point.at);

  return html`<${LineChart}
      x=${x}
      series=${[{ label: 'CPU %', values: points.map(point => point.cpuPct) }]}
      summary=${`CPU over the job's run, now ${pct(last?.cpuPct)}`}
      height=${90}
      format=${(/** @type {number} */ value) => `${value.toFixed(0)}%`}
    />
    <${LineChart}
      x=${x}
      series=${[{ label: 'RSS', values: points.map(point => point.rssBytes) }]}
      summary=${`Memory over the job's run, now ${bytes(last?.rssBytes)}`}
      height=${90}
      format=${bytes}
    />
    <p class="small muted">
      Now: ${pct(last?.cpuPct)} CPU · ${bytes(last?.rssBytes)}
      RSS${last?.diskBytes ? ` · ${bytes(last.diskBytes)} worktree` : ''}
    </p>`;
};

/**
 * Token usage and CPU/memory of a job, reloaded while it is active.
 *
 * @param {{ jobId: string, active: boolean }} props - The job, and whether it
 * is active
 * @returns {Markup} The two cards
 */
export const UsageAndLoad = ({ jobId, active }) => {
  const id = encodeURIComponent(jobId);
  const intervalMs = active ? ACTIVE_REFRESH_MS : undefined;
  const usage = useResource(
    signal => api.get(`/jobs/${id}/usage`, { signal }),
    [jobId],
    { intervalMs }
  );
  const samples = useResource(
    signal => api.get(`/jobs/${id}/samples?limit=720`, { signal }),
    [jobId],
    { intervalMs }
  );
  const totals = usage.data?.totals;
  let tokens = null;
  if (totals) {
    tokens = html`<${TokenTotals}
      totals=${totals}
      byModel=${usage.data?.byModel ?? []}
    />`;
  } else if (!usage.error) {
    tokens = html`<${Loading} />`;
  }

  let load = null;
  if (samples.data) {
    load = html`<${LoadCharts}
      points=${samples.data.samples ?? []}
      active=${active}
    />`;
  } else if (!samples.error) {
    load = html`<${Loading} />`;
  }

  return html`<div class="grid pair top">
    <${Card} title="Tokens">
      <${ErrorNotice} error=${usage.error} />
      ${tokens}
    <//>
    <${Card} title="CPU and memory">
      <${ErrorNotice} error=${samples.error} />
      ${load}
    <//>
  </div>`;
};
