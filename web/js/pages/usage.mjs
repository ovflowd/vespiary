import { useState } from 'preact/hooks';

import { LineChart } from '../components/chart.mjs';
import { SelectField } from '../components/fields/select-field.mjs';
import { RowCards } from '../components/row-cards.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { StatGrid } from '../components/stat-grid.mjs';
import { TruncatedText } from '../components/truncated-text.mjs';
import { Card } from '../components/ui/card.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { ShareBar } from '../components/ui/share-bar.mjs';
import { Stat } from '../components/ui/stat.mjs';
import { UsageCost } from '../components/usage-cost.mjs';
import { UsageWindows } from '../components/usage-windows.mjs';
import { api } from '../lib/api.mjs';
import { USAGE_GROUPS } from '../lib/constants.mjs';
import {
  clock,
  compact,
  duration,
  num,
  percentOf,
  providerLabel,
  totalTokens,
} from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { useLimits } from '../lib/resources.mjs';
import { isProjectLimited } from '../lib/rights.mjs';
import { href, jobPath, location, setQuery } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';

/** @import { Markup, ResourceOptions } from '../types.d.ts' */

/** The server may answer a slow page from memory; it is said from this age. */
const AS_OF_AFTER_MS = 30_000;

const RANGES = [
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: '90d', label: 'Last 90 days' },
];

const GROUP_LABELS = /** @type {Record<string, string>} */ ({
  provider: 'Provider',
  account: 'Account',
  model: 'Model',
  effort: 'Effort',
  day: 'Day',
  fix: 'First fix model',
  job: 'Job',
  node: 'Node',
  role: 'Role',
});

const NUMBER_COLUMNS = [
  { label: 'Input', class: 'num' },
  { label: 'Output', class: 'num' },
  { label: 'Cache r/w', class: 'num wide-only' },
  { label: 'Reasoning', class: 'num wide-only' },
  { label: 'Total', class: 'num' },
  { label: 'Cost', class: 'num' },
];

/**
 * How a period is kept fresh. Running jobs report usage all the time, and each
 * reload adds up the whole period: a long one, which that hardly changes,
 * follows once a minute only.
 *
 * @param {string} since - The period
 * @returns {ResourceOptions} What reloads it
 */
const freshness = since => ({
  events: ['24h', '7d'].includes(since) ? ['changed.usage'] : [],
  whenShown: true,
  intervalMs: 60_000,
});

/**
 * Token and cost totals of the period.
 *
 * @param {{ totals: any }} props - Totals of GET /usage
 * @returns {Markup} The stat row, or nothing before they loaded
 */
const Totals = ({ totals }) => {
  if (!totals) {
    return null;
  }

  return html`<${StatGrid}>
    <${Stat} label="Tokens" value=${compact(totalTokens(totals))} />
    <${Stat} label="Input" value=${compact(totals.inputTokens)} />
    <${Stat} label="Output" value=${compact(totals.outputTokens)} />
    <${Stat} label="Reasoning" value=${compact(totals.reasoningTokens)} />
    <${Stat} label="Cache read" value=${compact(totals.cacheReadTokens)} />
    <${Stat} label="Cost" value=${html`<${UsageCost} totals=${totals} />`} />
  <//>`;
};

/**
 * Says from when numbers are that are no longer new.
 *
 * @param {{ at?: number }} props - `asOf` of GET /usage
 * @returns {Markup} The line, or nothing for new numbers
 */
const AsOf = ({ at }) =>
  at && Date.now() - at > AS_OF_AFTER_MS
    ? html`<p class="muted small">As of ${clock(at)}</p>`
    : null;

/** Many times all other tokens, so it flattens their lines. */
const CACHE = 'Cache read';

/**
 * Input, output and reasoning tokens per day of the period, and the cache
 * reads for whoever asks for them.
 *
 * @param {{ since: string }} props - The period
 * @returns {Markup} The card
 */
const PerDay = ({ since }) => {
  const daily = useResource(
    signal => api.get(`/usage?by=day&since=${since}`, { signal }),
    [since],
    freshness(since)
  );
  const [hidden, setHidden] = useState([CACHE]);
  /**
   * @param {string} name - Line of the legend
   * @returns {void} No value
   */
  const toggle = name =>
    setHidden(
      hidden.includes(name)
        ? hidden.filter(item => item !== name)
        : [...hidden, name]
    );
  /** @type {any[]} */
  const days = (daily.data?.rows ?? []).toSorted(
    (/** @type {any} */ a, /** @type {any} */ b) =>
      String(a.key).localeCompare(String(b.key))
  );
  const total = days.reduce((sum, row) => sum + totalTokens(row), 0);

  if (daily.loading) {
    return html`<${SkeletonCard} label="Loading daily usage" />`;
  }
  return html`<${Card} title="Per day">
    <${ErrorNotice} error=${daily.error} />
    <${AsOf} at=${daily.data?.asOf} />
    ${
      days.length < 2
        ? html`<p class="muted small">
            Not enough days of data for a chart yet.
          </p>`
        : html`<${LineChart}
            x=${days.map(row => Date.parse(`${row.key}T12:00:00Z`))}
            series=${[
              { label: 'Input', values: days.map(row => row.inputTokens) },
              { label: 'Output', values: days.map(row => row.outputTokens) },
              {
                label: 'Reasoning',
                values: days.map(row => row.reasoningTokens),
              },
              {
                label: CACHE,
                values: days.map(row => row.cacheReadTokens),
              },
            ]}
            summary=${`Tokens per day over ${days.length} days, ${compact(total)} in total`}
            format=${compact}
            daily
            hidden=${hidden}
            toggle=${toggle}
          />`
    }
  <//>`;
};

/**
 * The 5-hour and weekly usage windows of every account, and of the CLIs' own
 * logins for runs without an account, as runs last reported them.
 *
 * @returns {Markup} The card
 */
const Limits = () => {
  const limits = useLimits();
  /** @type {any[]} */
  const records = limits.data?.limits ?? [];

  const cutoff = (limits.data?.now ?? Date.now()) - 60 * 60 * 1000;

  return html`<${Card} title="Usage limits" flush=${true}>
    <${ErrorNotice} error=${limits.error} retry=${limits.reload} />
    <${Loaded}
      empty=${!limits.loading && records.length === 0}
      fallback=${html`<${Empty} title="No usage limits reported yet"
        >Claude Code and Codex report them while a job or the orchestrator runs
        on a subscription login. Some setups don’t report limits, including
        Codex with an API key.<//
      >`}
    >
      <${RowCards}
        busy=${limits.loading}
        caption="Usage limits by account"
        columns=${['Account', 'Provider', 'Windows']}
      >
        ${records.map(record => {
          const windows =
            record.provider === 'codex'
              ? record.windows.filter(
                  (/** @type {{observedAt:number}} */ window) =>
                    window.observedAt >= cutoff
                )
              : record.windows;
          return html`<tr>
            <th scope="row">${record.label ?? 'Node login (no account)'}</th>
            <td data-label="Provider">${providerLabel(record.provider)}</td>
            <td data-label="Windows">
              ${
                windows.length
                  ? html`<${UsageWindows} windows=${windows} />`
                  : html`<span class="muted small"
                      >No recent reading from Codex. Limits are available only
                      when a subscription run reports them.</span
                    >`
              }
            </td>
          </tr>`;
        })}
      <//>
    <//>
  <//>`;
};

/**
 * One group's usage, with its share of the period's tokens.
 *
 * @param {{ row: any, by: string, total: number }} props - The row, the
 * grouping, and the tokens of the period
 * @returns {Markup} The table row
 */
const UsageRow = ({ row, by, total }) => {
  const key = row.key ?? 'unknown';
  const name = by === 'provider' ? providerLabel(key) : key;
  return html`<tr>
    <th scope="row">
      ${
        by === 'fix'
          ? html`${name}
              <div class="usage-fix muted small">
                ${row.passed} of ${row.attempts} passed on the first try ·
                ${' '}${duration(row.durationMs)} with fallback
              </div>`
          : html`<${TruncatedText} text=${name}>
              ${by === 'job' && row.key ? html`<a href=${href(jobPath(row.key))}>${name}</a>` : html`<span>${name}</span>`}
            <//>`
      }
    </th>
    <td data-label="Share">
      <${ShareBar}
        label=${`Share of ${name} in all tokens`}
        value=${percentOf(totalTokens(row), total)}
      />
    </td>
    <td class="num" data-label="Input">${num(row.inputTokens)}</td>
    <td class="num" data-label="Output">${num(row.outputTokens)}</td>
    <td class="num wide-only" data-label="Cache r/w">
      ${num(row.cacheReadTokens)} / ${num(row.cacheWriteTokens)}
    </td>
    <td class="num wide-only" data-label="Reasoning">
      ${num(row.reasoningTokens)}
    </td>
    <td class="num" data-label="Total">${num(totalTokens(row))}</td>
    <td class="num" data-label="Cost"><${UsageCost} totals=${row} /></td>
  </tr>`;
};

/**
 * The group-by and period pickers, kept in the URL.
 *
 * @param {{ by: string, since: string }} props - The picked grouping and period
 * @returns {Markup} The two selects
 */
const UsagePickers = ({ by, since }) =>
  html`<${SelectField}
      label="Group by"
      value=${by}
      onChange=${(/** @type {string} */ value) => setQuery({ by: value })}
      options=${USAGE_GROUPS.map(group => ({
        value: group,
        label: GROUP_LABELS[group] ?? group,
      }))}
    />
    <${SelectField}
      label="Period"
      value=${since}
      onChange=${(/** @type {string} */ value) => setQuery({ since: value })}
      options=${RANGES}
    />`;

/**
 * Tokens and cost by provider, account, model, day, job or node.
 *
 * @returns {Markup} The page
 */
export const UsagePage = () => {
  const query = location.value.query;
  const requestedBy = query.get('by') ?? '';
  const by = USAGE_GROUPS.includes(requestedBy) ? requestedBy : 'provider';
  const requestedSince = query.get('since') ?? '';
  const since = RANGES.some(range => range.value === requestedSince)
    ? requestedSince
    : '7d';
  const grouped = useResource(
    signal => api.get(`/usage?by=${by}&since=${since}`, { signal }),
    [by, since],
    freshness(since)
  );
  /** @type {any[]} */
  const rows = grouped.data?.rows ?? [];
  const total =
    totalTokens(grouped.data?.totals) ||
    rows.reduce((sum, row) => sum + totalTokens(row), 0);
  const label = GROUP_LABELS[by] ?? by;

  return html`<${PageHeader}
      title="Usage"
      description=${
        isProjectLimited()
          ? "Tokens your projects' jobs used, what they cost, and how much of each subscription's usage limits is left."
          : "Tokens used, what they cost, and how much of each subscription's usage limits is left."
      }
    >
      <${UsagePickers} by=${by} since=${since} />
    <//>
    <div class="stack">
      <${ErrorNotice} error=${grouped.error} retry=${grouped.reload} />
      <${AsOf} at=${grouped.data?.asOf} />
      <${Totals} totals=${grouped.data?.totals} />
      <${Limits} />
      <${PerDay} since=${since} />
      <${Card} title=${`By ${label.toLowerCase()}`} flush=${true}>
        <${Loaded}
          empty=${!grouped.loading && rows.length === 0}
          fallback=${html`<${Empty} title="No usage recorded in this period" />`}
        >
          <${RowCards}
            busy=${grouped.loading}
            caption=${`Usage by ${by}`}
            columns=${[label, 'Share', ...NUMBER_COLUMNS]}
          >
            ${rows.map(row => html`<${UsageRow} row=${row} by=${by} total=${total} />`)}
          <//>
        <//>
      <//>
    </div>`;
};
