import { useState } from 'preact/hooks';

import { RelatedRunAgain } from '../components/job-actions.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { Markdown } from '../components/markdown.mjs';
import { Pagination } from '../components/pagination.mjs';
import { ActionsCell, RowAction } from '../components/row-actions.mjs';
import { SelectionBar } from '../components/selection-bar.mjs';
import { JobTitle, TruncatedText } from '../components/truncated-text.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  DataTable,
  Empty,
  ErrorNotice,
  PageHeader,
  Time,
} from '../components/ui.mjs';
import { UserLink } from '../components/user-link.mjs';
import { api } from '../lib/api.mjs';
import { DOCS_URL } from '../lib/constants.mjs';
import { DraftScope } from '../lib/draft-scope.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { FindingActions, MoreActions } from './followup-actions.mjs';
import {
  bulkScope,
  defaults,
  filterFindings,
  statuses,
  statusOf,
} from './followup-filters.mjs';

const columns = [
  { label: 'Severity', class: 'finding-badge' },
  { label: 'Class', class: 'finding-badge' },
  'Finding',
  'Source',
  'Location',
  'Age',
  ACTIONS_COLUMN,
];
/** Link to the daemon review policy. */
const settings = () =>
  html`<a href=${href('/settings/swarm/review')}>Settings → Review</a>`;

/** Counts and recurrence include all visible dispositions across API cursors.
 * @param {AbortSignal} signal - Superseded refresh
 * @param {string} [id] - Deep link */
async function registry(signal, id) {
  const items = [];
  let after = '';
  let review;
  do {
    const result = await api.get(
      `/followups?dismissed=1&limit=200${after ? `&after=${encodeURIComponent(after)}` : ''}`,
      { signal }
    );
    items.push(...result.items);
    review = result.review;
    after = result.next;
  } while (after);
  if (id) {
    const detail = await api.get(`/followups/${encodeURIComponent(id)}`, {
      signal,
    });
    const match = items.find(item => item.id === id);
    return { items, review, detail: { ...match, ...detail } };
  }
  return { items, review };
}

/** @param {{id?:string}} props - Optional registry record */
export function FollowupsPage({ id }) {
  return html`<${Registry} key=${id ?? ''} id=${id} />`;
}

/** @param {{id?:string}} props - Optional registry record */
function Registry({ id }) {
  const { data, error, loading, reload } = useResource(
    signal => registry(signal, id),
    [id],
    { events: ['job.review', 'job.updated', 'job.queued', 'settings.changed'] }
  );
  return html`<${PageHeader}
      title="Review follow-ups"
      description="Minor findings from reviews that did not block landing. Dismiss them, turn them into jobs or export them as issues."
    >
      ${id ? html`<a href=${href('/followups')}>All follow-ups</a>` : isAdmin() && settings()}
      <${RowAction}
        labelled
        icon="refresh"
        label="Refresh"
        title="Refresh"
        onClick=${reload}
    /><//>
    <${ErrorNotice} error=${error} />
    ${loading && html`<${DataTable} caption="Review follow-ups" columns=${columns} card busy />`}
    ${data && html`<${FollowupsList} ...${data} refresh=${reload} />`} `;
}

/** @param {{items:any[],detail?:any,review?:any,refresh:()=>void,admin?:boolean}} props - Authorized registry */
export function FollowupsList({
  items,
  detail,
  review,
  refresh,
  admin = isAdmin(),
}) {
  const state = useFindings(items, detail, admin);
  const { visible, selectable, selected, checked, check, apply } = state;
  const allSelected = selected.length === visible.length;
  if (!items.length && !detail) {
    return html`<${EmptyRegistry} review=${review} />`;
  }
  return html`<${DraftScope} name="followupDismissals"
    ><div class="stack">
      ${!detail && html`<${FindingFilters} items=${items} ...${state} />`}
      ${
        visible.length
          ? html`
              ${
                selectable &&
                html`<${SelectionBar}
                  count=${selected.length}
                  clear=${() => check([])}
                  ><${FindingActions} items=${selected} bulk refresh=${refresh}
                /><//>`
              }
              <${DataTable}
                class="card flush table-wrap finding-table"
                footer=${!detail && html`<${Pagination} page=${state.page} size=${state.size} total=${state.rows.length} change=${state.change} />`}
                caption="Review follow-ups"
                columns=${[
                  selectable
                    ? {
                        class: 'select-cell',
                        label: html`<input
                          type="checkbox"
                          aria-label="Select page"
                          checked=${allSelected}
                          indeterminate=${selected.length > 0 && !allSelected}
                          onChange=${() => check(allSelected ? [] : visible.map(item => item.id))}
                        />`,
                      }
                    : null,
                  ...columns,
                ]}
              >
                ${visible.map(item => html`<${FindingRow} key=${item.id} item=${item} admin=${admin} detail=${Boolean(detail)} items=${items} refresh=${refresh} checked=${checked.includes(item.id)} toggle=${selectable ? () => check(checked.includes(item.id) ? checked.filter(id => id !== item.id) : [...checked, item.id]) : null} />`)}
              <//>
            `
          : html`<${Empty} title="No matching follow-ups"
              ><button type="button" onClick=${() => apply(defaults)}>
                Reset filters
              <//><//
            >`
      }
    </div><//
  >`;
}

/** @param {{item:any,items:any[],detail:boolean,admin:boolean,checked:boolean,toggle:(()=>void)|null,refresh:()=>void}} props - One finding */
function FindingRow({ item, items, detail, admin, checked, toggle, refresh }) {
  const [expanded, expand] = useState(detail);
  const f = item.finding;
  const file = `${f.location.file}:${f.location.line}`;
  const code = html`<code>${file}</code>`;
  return html`<tr>
      ${toggle && html`<td class="select-cell"><input type="checkbox" aria-label=${`Select ${file}`} checked=${checked} onChange=${toggle} /></td>`}
      <td>
        <${Badge}
          tone=${{ critical: 'danger', high: 'danger', medium: 'warn' }[String(f.severity)] ?? 'neutral'}
          >${f.severity}<//
        >
      </td>
      <td><${Badge} plain>${f.class}<//></td>
      <td class="finding-summary">
        <${TruncatedText} text=${f.suggestion}
          ><button
            type="button"
            class="ghost truncate finding-title"
            aria-expanded=${expanded}
            onClick=${() => expand(!expanded)}
          >
            ${f.suggestion}
          </button><//
        >
      </td>
      <td class="finding-source">
        <div class="row-actions">
          <${JobTitle}
            job=${{ title: item.workTitle || 'Work item' }}
            href=${href(jobPath(item.workId))}
            class="badge"
          />
          <a href=${href(jobPath(item.reviewId))} aria-label="Review report"
            ><${Badge} plain>Review<//></a
          >
        </div>
      </td>
      <td class="finding-location">
        <${TruncatedText} text=${file}>
          ${item.fileUrl ? html`<a href=${item.fileUrl}>${code}</a>` : code}
        <//>
      </td>
      <td class="finding-age"><${Time} at=${item.createdAt} /></td>
      <${ActionsCell}>
        ${admin && statusOf(item) === 'Open' && html`<${FindingActions} items=${[item]} refresh=${refresh} />`}
        ${item.issueUrl && html`<a href=${item.issueUrl}>Exported issue</a>`}
        ${item.jobId && html`<a href=${href(jobPath(item.jobId))}>Queued job</a>`}
        <${MoreActions} item=${item}
      /><//>
    </tr>
    ${expanded && html`<${FindingDetail} item=${item} items=${items} file=${file} selectable=${Boolean(toggle)} />`}`;
}

/** @param {{item:any,items:any[],file:string,selectable:boolean}} props - Evidence and history */
function FindingDetail({ item, items, file, selectable }) {
  const f = item.finding;
  return html`<tr>
    <td colspan=${columns.length + Number(selectable)}>
      <div class="stack finding-detail break-anywhere">
        <strong
          >${item.project} ·
          ${items.filter(i => i.projectId === item.projectId && i.finding.class === f.class).length}
          in class ${f.class}</strong
        >
        <span
          >${file} ·
          ${[f.location.component, f.location.symbol, f.origin, f.reachable, item.rule].filter(Boolean).join(' · ')}</span
        >
        <strong>Reproduction</strong
        ><${Markdown} source=${f.reproduction || 'Unavailable'} />
        <strong>Suggestion</strong><${Markdown} source=${f.suggestion} />
        <div class="row control-row">
          <a href=${href(jobPath(item.workId))}>Work item</a
          ><${RelatedRunAgain} id=${item.workId} />
          <a href=${href(jobPath(item.reviewId))}>Review report</a
          ><${RelatedRunAgain} id=${item.reviewId} />
        </div>
        <div class="row">
          Filed by <${UserLink} actor="review-autopilot" />
          <${Time} at=${item.createdAt} />
          ${item.dismissedAt && html`Dismissed by <${UserLink} actor=${item.dismissedBy || 'Unknown'} /> <${Time} at=${item.dismissedAt} /> ${item.dismissalReason}`}
        </div>
      </div>
    </td>
  </tr>`;
}

/** @param {{items:any[], filters:typeof defaults,counts:Record<string,number>,apply:(changes:Partial<typeof defaults>)=>void}} props - Registry facets */
function FindingFilters({ items, filters, counts, apply }) {
  /** @param {'project'|'severity'|'category'} key - Facet
   * @param {string} label - Accessible name
   * @param {string[]} values - Available options */
  const facet = (key, label, values) =>
    html`<label
      >${label}<select
        value=${filters[key]}
        onChange=${(/** @type {Event} */ e) => apply({ [key]: /** @type {HTMLSelectElement} */ (e.currentTarget).value })}
      >
        <option value="">All</option>
        ${[...new Set([...values, filters[key]])]
          .filter(Boolean)
          .toSorted()
          .map(value => html`<option value=${value}>${value}</option>`)}
      </select></label
    >`;
  return html`<${FilterBar}>
    <label
      >Search<input
        type="search"
        placeholder="Findings, files or work items"
        value=${filters.search}
        onInput=${(/** @type {Event} */ e) => apply({ search: /** @type {HTMLInputElement} */ (e.currentTarget).value })}
    /></label>
    ${facet(
      'project',
      'Project',
      items.map(i => i.project)
    )}
    ${facet(
      'category',
      'Class',
      items.map(i => i.finding.class)
    )}
    ${facet(
      'severity',
      'Severity',
      items.map(i => i.finding.severity)
    )}
    <div class="policy-segments" role="group" aria-label="Status">
      ${statuses.map(status => html`<button class="small" type="button" aria-pressed=${filters.status === status} onClick=${() => apply({ status })}>${status} (${counts[status]})</button>`)}
    </div>
  <//>`;
}
/** @param {{review:any}} props - Daemon defaults */
function EmptyRegistry({ review }) {
  const off =
    review &&
    [
      !review.enabled ? 'Review autopilot is off' : '',
      review.enabled && review.paused ? 'Review autopilot is paused' : '',
      review.convergence === 'strict' ? 'Convergence mode is off' : '',
    ]
      .filter(Boolean)
      .join('. ');
  return html`<${Empty} icon="check" title="No follow-ups yet">
    <p>
      Review autopilot files minor findings here when reviews use the structured
      contract.
    </p>
    ${off && html`<p>${off}. ${settings()}</p>`}
    <a href=${`${DOCS_URL}/review-convergence.md`}
      >How review follow-ups work</a
    ><//
  >`;
}

/** @param {any[]} items - Registry
 * @param {any} detail - Direct link
 * @param {boolean} admin - Owner controls */
function useFindings(items, detail, admin) {
  const [filters, setFilters] = useState(defaults);
  const [checked, check] = useState(/** @type {string[]} */ ([]));
  const [number, setNumber] = useState(1);
  const [size, setSize] = useState(25);
  const { rows, counts } = filterFindings(items, filters);
  const page = Math.min(number, Math.max(1, Math.ceil(rows.length / size)));
  const visible = detail
    ? [detail]
    : rows.slice((page - 1) * size, page * size);
  const { selected } = bulkScope(visible, checked);
  const selectable = admin && !detail && filters.status === 'Open';
  /** @param {number} target - Page
   * @param {number} limit - Page size */
  function change(target, limit) {
    check([]);
    setNumber(target);
    setSize(limit);
  }
  /** @param {Partial<typeof defaults>} values - Changed facets */
  function apply(values) {
    change(1, size);
    setFilters({ ...filters, ...values });
  }
  return {
    filters,
    counts,
    apply,
    visible,
    selectable,
    selected,
    check,
    checked,
    rows,
    page,
    size,
    change,
  };
}
