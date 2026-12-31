import { useState } from 'preact/hooks';

import { sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { jobRowTime } from '../lib/row-times.mjs';
import { ChildActions } from './child-actions.mjs';
import { SelectField } from './fields/select-field.mjs';
import { FilteredEmpty } from './filtered-empty.mjs';
import { PriorityBadge } from './job-priority.mjs';
import { FilterBar } from './list-controls.mjs';
import { Progress, RelationBadge, names } from './relations.mjs';
import { JobTitle } from './truncated-text.mjs';
import { DataTable } from './ui/data-table.mjs';
import { StateBadge } from './ui/state-badge.mjs';
import { Time } from './ui/time.mjs';
import { UserLink } from './user-link.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * @param {{job:any,row:any}} props - Source job and related job
 * @returns {Markup} Markup for the relation badge.
 */
function ChildRow({ job, row: r }) {
  return html`<tr class="job-row">
    <td class="job-title">
      <div class="job-line">
        <${RelationBadge}
          edge=${r}
          source=${job.stack?.find((/** @type {any} */ other) => other.id === r.relatedId) ?? job}
        />
        <${JobTitle} job=${r} href=${href(jobPath(r.id))} />
      </div>
      <div class="small muted">
        ${r.provider} ${r.model} · <${UserLink} actor=${r.createdBy} /> ·
        <${Time} ...${jobRowTime(r)} />
        <${PriorityBadge} priority=${r.priority} />
      </div>
      ${r.resultSummary && html`<div>${r.resultSummary}</div>`}
    </td>
    <td class="nowrap">
      <${StateBadge} state=${r.state} startedAt=${r.startedAt} />
    </td>
  </tr>`;
}

/** Jobs on one page of the list. */
const PAGE = 20;

/**
 * @param {{start:number,total:number,move:(page:number)=>void}} props - First row shown, all rows and the page to show
 * @returns {Markup} Markup for the row.
 */
const Pages = ({ start, total, move }) =>
  html`<div class="row control-row">
    <button disabled=${!start} onClick=${() => move(start / PAGE - 1)}>
      Previous
    </button>
    <button
      disabled=${start + PAGE >= total}
      onClick=${() => move(start / PAGE + 1)}
    >
      Next
    </button>
  </div>`;

/**
 * @param {{job:any,rows:any[],title:string|false}} props - Source job, jobs of one kind and their name where there are several kinds
 * @returns {Markup} Markup for the data table.
 */
const JobGroup = ({ job, rows, title }) =>
  html`${title && html`<h3>${title}</h3>`}
    <${DataTable}
      card
      caption=${title || 'Related jobs'}
      columns=${['Job', 'State']}
    >
      ${rows.map(r => html`<${ChildRow} key=${r.id} job=${job} row=${r} />`)}
    <//>`;

/**
 * @param {{job:any,reload:()=>void|Promise<void>}} props - Filterable child list
 * @returns {Markup} Markup for “Sub-job filters”.
 */
export function ChildList({ job, reload }) {
  const [type, setType] = useState('');
  const [state, setState] = useState('');
  const [oldest, sort] = useState(true);
  const [page, move] = useState(0);
  /** @type {any[]} */
  const all = job.relatedJobs ?? [];
  const rows = all.filter(
    r => (!type || type === r.type) && (!state || state === r.state)
  );
  if (!oldest) {
    rows.reverse();
  }
  const last = Math.max(0, Math.ceil(rows.length / PAGE) - 1);
  const start = Math.min(page, last) * PAGE;
  const groups = Map.groupBy(rows.slice(start, start + PAGE), r => r.type);
  /** @param {string} key - Filter
   * @param {string} value - Selection
   * @param {(v:string)=>void} set - Setter
   * @returns {Markup} Markup for the select field.
   */
  const filter = (key, value, set) =>
    html`<${SelectField}
      label=${sentenceCase(key)}
      value=${value}
      options=${[
        { value: '', label: 'All' },
        // Keep a selection whose last job a live update just removed.
        ...[...new Set([...all.map(r => r[key]), value])]
          .filter(Boolean)
          .map(v => ({
            value: v,
            label: names[v] ?? sentenceCase(v),
          })),
      ]}
      onChange=${(/** @type {string} */ next) => {
        set(next);
        move(0);
      }}
    />`;
  /** Clears the sub-job filters and returns to the first page. */
  const reset = () => {
    setType('');
    setState('');
    move(0);
  };
  return html`<div class="stack child-list">
    <${Progress} job=${job} />
    <${FilterBar}
      label="Sub-job filters"
      summary=${html`<${ChildActions} rows=${rows} projectId=${job.projectId} reload=${reload} />`}
    >
      ${filter('type', type, setType)}${filter('state', state, setState)}
      <button type="button" onClick=${() => sort(!oldest)}>
        ${oldest ? 'Oldest first' : 'Newest first'}
      </button>
    <//>
    ${Array.from(groups, ([key, group]) => html`<${JobGroup} key=${key} job=${job} rows=${group} title=${groups.size > 1 && `${names[key]} (${rows.filter(r => r.type === key).length})`} />`)}
    ${!rows.length && (type || state ? html`<${FilteredEmpty} title="No matching jobs" onReset=${reset} />` : html`<p>No sub-jobs yet</p>`)}
    ${rows.length > PAGE && html`<${Pages} start=${start} total=${rows.length} move=${move} />`}
  </div>`;
}
