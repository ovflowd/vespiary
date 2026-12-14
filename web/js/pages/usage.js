import { LineChart } from "../components/chart.js";
import { Card, Empty, ErrorNotice, Loading, Meter, PageHeader, Stat } from "../components/ui.js";
import { api } from "../lib/api.js";
import { USAGE_GROUPS } from "../lib/constants.js";
import { compact, num, totalTokens, usd } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { location, setQuery } from "../lib/router.js";

const RANGES = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
];
const GROUP_LABELS = /** @type {Record<string, string>} */ ({
  provider: "Provider",
  account: "Account",
  model: "Model",
  day: "Day",
  job: "Job",
  node: "Node",
  role: "Role",
});

export function UsagePage() {
  const query = location.value.query;
  const by = USAGE_GROUPS.includes(query.get("by") ?? "") ? /** @type {string} */ (query.get("by")) : "provider";
  const since = RANGES.some((range) => range.value === query.get("since"))
    ? /** @type {string} */ (query.get("since"))
    : "7d";

  const grouped = useResource((signal) => api.get(`/usage?by=${by}&since=${since}`, { signal }), [by, since]);
  const daily = useResource((signal) => api.get(`/usage?by=day&since=${since}`, { signal }), [since]);

  const data = /** @type {any} */ (grouped.data);
  const rows = /** @type {any[]} */ (data?.rows ?? []);
  const totals = data?.totals;
  const days = /** @type {any[]} */ (
    (/** @type {any} */ (daily.data)?.rows ?? []).toSorted((/** @type {any} */ a, /** @type {any} */ b) =>
      String(a.key).localeCompare(String(b.key)),
    )
  );
  const maxTokens = Math.max(1, ...rows.map((row) => totalTokens(row)));

  return html`<${PageHeader} title="Usage" description="Tokens and cost by provider, account, model, day, job or node.">
      <label class="row small">
        Group by
        <select value=${by} onChange=${(/** @type {any} */ event) => setQuery({ by: event.currentTarget.value })}>
          ${USAGE_GROUPS.map((group) => html`<option value=${group}>${GROUP_LABELS[group] ?? group}</option>`)}
        </select>
      </label>
      <label class="row small">
        Period
        <select value=${since} onChange=${(/** @type {any} */ event) => setQuery({ since: event.currentTarget.value })}>
          ${RANGES.map((range) => html`<option value=${range.value}>${range.label}</option>`)}
        </select>
      </label>
    <//>
    <div class="stack">
      <${ErrorNotice} error=${grouped.error} retry=${grouped.reload} />
      ${
        totals
          ? html`<div class="stats">
              <${Stat} label="Tokens" value=${compact(totalTokens(totals))} />
              <${Stat} label="Input" value=${compact(totals.inputTokens)} />
              <${Stat} label="Output" value=${compact(totals.outputTokens)} />
              <${Stat} label="Cache read" value=${compact(totals.cacheReadTokens)} />
              <${Stat} label="Cost" value=${usd(totals.costUsd)} hint="where the provider reports it" />
            </div>`
          : null
      }
      <${Card} title="Per day">
        <${ErrorNotice} error=${daily.error} />
        ${
          days.length < 2
            ? html`<p class="muted small">
                ${daily.loading ? "Loading…" : "Not enough days of data for a chart yet."}
              </p>`
            : html`<${LineChart}
                x=${days.map((row) => Date.parse(`${row.key}T12:00:00Z`))}
                series=${[
                  { label: "Input", values: days.map((row) => row.inputTokens) },
                  { label: "Output", values: days.map((row) => row.outputTokens) },
                  { label: "Cache read", values: days.map((row) => row.cacheReadTokens) },
                ]}
                summary=${`Tokens per day over ${days.length} days, ${compact(days.reduce((sum, row) => sum + totalTokens(row), 0))} in total`}
                format=${(/** @type {number} */ value) => compact(value)}
              />`
        }
      <//>
      <${Card} title=${`By ${(GROUP_LABELS[by] ?? by).toLowerCase()}`} flush=${true}>
        ${
          grouped.loading
            ? html`<${Loading} />`
            : rows.length === 0
              ? html`<${Empty} title="No usage recorded in this period" />`
              : html`<div class="table-wrap">
                  <table>
                    <caption class="sr-only">
                      Usage by ${by}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">${GROUP_LABELS[by] ?? by}</th>
                        <th scope="col">Share</th>
                        <th scope="col" class="num">Input</th>
                        <th scope="col" class="num">Output</th>
                        <th scope="col" class="num">Cache r/w</th>
                        <th scope="col" class="num">Reasoning</th>
                        <th scope="col" class="num">Total</th>
                        <th scope="col" class="num">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${rows.map(
                        (row) =>
                          html`<tr>
                            <th scope="row">
                              ${by === "job" && row.key ? html`<a href=${`#/jobs/${row.key}`}>${row.key}</a>` : (row.key ?? "unknown")}
                            </th>
                            <td>
                              <${Meter}
                                label=${`${row.key ?? "unknown"} share`}
                                value=${(totalTokens(row) / maxTokens) * 100}
                                detail=" "
                              />
                            </td>
                            <td class="num">${num(row.inputTokens)}</td>
                            <td class="num">${num(row.outputTokens)}</td>
                            <td class="num">${num(row.cacheReadTokens)} / ${num(row.cacheWriteTokens)}</td>
                            <td class="num">${num(row.reasoningTokens)}</td>
                            <td class="num">${num(totalTokens(row))}</td>
                            <td class="num">${usd(row.costUsd)}</td>
                          </tr>`,
                      )}
                    </tbody>
                  </table>
                </div>`
        }
      <//>
    </div>`;
}
