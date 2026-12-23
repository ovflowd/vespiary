import { useEffect, useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { Pagination } from '../components/pagination.mjs';
import { RowAction } from '../components/row-actions.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import {
  ACTIONS_COLUMN,
  DataTable,
  Empty,
  ErrorNotice,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { DOCS_URL } from '../lib/constants.mjs';
import { DraftScope } from '../lib/draft-scope.mjs';
import { useResource, useDebounced } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import { FindingActions } from './followup-actions.mjs';
import { CleanUps } from './followup-clean-up.mjs';
import {
  defaults,
  filterFindings,
  statuses,
  statusLabel,
} from './followup-filters.mjs';
import { FindingGroup, occurrences } from './followup-row.mjs';

const columns = [
  { label: 'Severity', class: 'finding-badge' },
  { label: 'Class', class: 'finding-badge' },
  'Finding',
  'Source',
  'Location',
  'Age',
  ACTIONS_COLUMN,
];
/** A decision needs its question first. The rest is in Details. */
const decisionColumns = [columns[0], 'Decision', 'Location', ACTIONS_COLUMN];
/** Link to the daemon review policy. */
const settings = () =>
  html`<a href=${href('/settings/swarm/review')}>Settings → Review</a>`;

/** @param {{id?:string}} props - Optional registry record */
export function FollowupsPage({ id }) {
  const view =
    location.value.query.get('view') === 'agents' ? 'agents' : 'person';
  return id
    ? html`<${Detail} key=${id} id=${id} />`
    : html`<${Registry} key=${view} view=${view} />`;
}

/** @param {{view:string,open?:{person:number,agents:number}}} props - Who acts on the follow-ups shown */
const Views = ({ view, open }) =>
  html`<${Tabs}
    primary
    label="Follow-ups views"
    value=${view}
    onChange=${(/** @type {string} */ next) => setQuery({ view: next === 'person' ? null : next })}
    tabs=${[
      { id: 'person', label: 'Needs you', count: open?.person },
      { id: 'agents', label: 'For agents', count: open?.agents, calm: true },
    ]}
  />`;

/** Keep typed text mounted while the result page changes. */
function useQuery() {
  const [filters, setFilters] = useState(defaults);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(25);
  /** @param {number} target - Page
   * @param {number} limit - Rows per page */
  function change(target, limit) {
    setPage(target);
    setSize(limit);
  }
  /** @param {Partial<typeof defaults>} values - Changed facets */
  function apply(values) {
    setPage(1);
    setFilters({ ...filters, ...values });
  }
  return { filters, page, size, apply, change };
}

/** @param {ReturnType<typeof useQuery>} query - Current page
 * @param {number|undefined} total - Matching groups */
function useClamp({ page, size, change }, total) {
  useEffect(() => {
    if (total !== undefined && page > 1 && (page - 1) * size >= total) {
      change(Math.max(1, Math.ceil(total / size)), size);
    }
  }, [total, page, size]);
}

/** @param {URLSearchParams} params - Filters for a compact selection */
async function loadSelection(params) {
  const result = await api.get(`/followups?grouped=selection&${params}`);
  return result.items.flatMap(occurrences);
}

/** @param {{id?:string,reload:()=>void}} props - Registry navigation */
function Header({ id, reload }) {
  return html`<${PageHeader}
    title="Follow-ups"
    description="Defects that code reviews found and that no change fixed yet. Agents work through them. You decide only what they cannot."
  >
    ${id ? html`<a href=${href('/followups')}>All follow-ups</a>` : isAdmin() && settings()}
    <${RowAction}
      labelled
      icon="refresh"
      label="Refresh"
      title="Refresh"
      onClick=${reload}
  /><//>`;
}

const events = ['job.review', 'job.updated', 'job.queued', 'settings.changed'];

/** @param {{id:string}} props - One follow-up, with its evidence open */
function Detail({ id }) {
  const query = useQuery();
  const { data, error, loading, reload } = useResource(
    signal => api.get(`/followups/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events }
  );
  return html`<${Header} id=${id} reload=${reload} />
    <${ErrorNotice} error=${error} />
    <${DraftScope} name="followupDismissals">
      ${loading && html`<${Placeholder} />`}
      ${data && html`<${Results} ...${query} items=${[data]} total=${1} detail=${true} admin=${isAdmin()} refresh=${reload} selectAll=${() => []} />`}
    <//>`;
}

/** Keep the columns while records load.
 * @param {{decide?:boolean}} props - Whether they wait for a person */
const Placeholder = ({ decide }) =>
  html`<${DataTable}
    caption="Review follow-ups"
    columns=${decide ? decisionColumns : columns}
    card
    busy
  />`;

/** @param {{view:string}} props - Who acts on the follow-ups shown */
function Registry({ view }) {
  const query = useQuery();
  const { filters, page, size } = query;
  const search = useDebounced(filters.search, 200);
  const params = new URLSearchParams({
    ...filters,
    for: view,
    search,
    limit: String(size),
    offset: String((page - 1) * size),
  });
  const { data, error, loading, reload } = useResource(
    signal => api.get(`/followups?grouped=page&${params}`, { signal }),
    [String(params)],
    { events }
  );
  useClamp(query, data?.total);
  const empty = data?.facets?.project.length === 0;
  return html`<${Header} reload=${reload} />
    <${Views} view=${view} open=${data?.open} />
    <${ErrorNotice} error=${error} />
    <${DraftScope} name="followupDismissals"
      ><${TabPanel} id=${view} class="stack">
        ${view === 'agents' && html`<${AgentTools} query=${query} data=${data} empty=${empty} refresh=${reload} />`}
        ${loading && html`<${Placeholder} decide=${view === 'person'} />`}
        ${empty && html`<${EmptyRegistry} review=${data.review} agents=${view === 'agents' ? undefined : data.open?.agents} />`}
        ${data && !empty && search === filters.search && html`<${Results} key=${String(params)} ...${query} items=${data.items} total=${data.total} detail=${false} decide=${view === 'person'} admin=${isAdmin()} refresh=${reload} selectAll=${() => loadSelection(params)} />`}
      <//><//
    >`;
}

/** What a person needs to steer the agents, and to look things up.
 * @param {{query:ReturnType<typeof useQuery>,data:any,empty:boolean,refresh:()=>void}} props - Loaded page */
const AgentTools = ({ query, data, empty, refresh }) => html`
  ${data?.cleanUps && html`<${CleanUps} items=${data.cleanUps} automatic=${data.review?.autoCleanUp} refresh=${refresh} />`}
  ${!empty && html`<${FindingFilters} ...${query} facets=${data?.facets} counts=${data?.counts ?? {}} />`}
`;

/** @param {{items:any[],detail?:any,review?:any,refresh:()=>void,admin?:boolean}} props - In-memory registry for previews */
export function FollowupsList({
  items,
  detail,
  review,
  refresh,
  admin = isAdmin(),
}) {
  const query = useQuery();
  const { filters, page, size } = query;
  const { rows, counts } = filterFindings(items, filters);
  const ids = new Set(rows.map(i => i.id));
  const groups = Array.from(
    Map.groupBy(items, i => i.groupId ?? i.id).values()
  ).filter(group => group.some(i => ids.has(i.id)));
  const visible = groups
    .slice((page - 1) * size, page * size)
    .flat()
    .map(i => ({ ...i, matches: ids.has(i.id) }));
  const facets = {
    project: items.map(i => i.project),
    category: items.map(i => i.finding.class),
    severity: items.map(i => i.finding.severity),
  };
  if (!items.length && !detail) {
    return html`<${EmptyRegistry} review=${review} />`;
  }
  return html`<${DraftScope} name="followupDismissals"
    ><div class="stack">
      ${!detail && html`<${FindingFilters} ...${query} facets=${facets} counts=${counts} />`}
      <${Results}
        key=${JSON.stringify(query)}
        ...${query}
        items=${detail ? [detail] : visible}
        total=${groups.length}
        detail=${Boolean(detail)}
        admin=${admin}
        refresh=${refresh}
        selectAll=${() => rows}
      /></div
  ><//>`;
}

/** @typedef {ReturnType<typeof useQuery> & {items:any[],total:number,detail:boolean,decide?:boolean,admin:boolean,refresh:()=>void,selectAll:()=>any[]|Promise<any[]>}} ResultProps */

/** @param {ResultProps} props - Selection scope */
function useSelection(props) {
  const { items, admin, detail, filters, total, size, refresh, selectAll } =
    props;
  const [selected, select] = useState(/** @type {any[]} */ ([]));
  const selectable = admin && !detail && filters.status === 'Open';
  /** Clear a snapshot once its actions have run. */
  const finish = () => {
    select([]);
    refresh();
  };
  /** Select past this page. */
  const everything = async () => {
    const all = await selectAll();
    select(all);
  };
  const checked = new Set(selected.map(i => i.id));
  const matching = items.filter(i => i.matches !== false).flatMap(occurrences);
  /** @param {any[]} members - Page, group or single finding */
  function selection(members) {
    const count = members.filter(i => checked.has(i.id)).length;
    const ids = new Set(members.map(i => i.id));
    const full = count === members.length;
    return {
      checked: full,
      partial: count > 0 && !full,
      toggle: selectable
        ? () =>
            select([
              ...selected.filter(i => !ids.has(i.id)),
              ...(full ? [] : members),
            ])
        : null,
    };
  }
  const scope = selection(matching);
  const toolbar = html`
    ${
      selectable &&
      html`<div class="row control-row" role="group" aria-label="Bulk actions">
        <label class="check"
          ><input
            type="checkbox"
            checked=${scope.checked}
            indeterminate=${scope.partial}
            onChange=${scope.toggle}
          />Select page</label
        >
        ${total > size && html`<${ActionButton} onClick=${everything}>Select all matching<//>`}
        <span role="status">${selected.length} selected</span>
        ${
          selected.length > 0 &&
          html`<${FindingActions} items=${selected} bulk refresh=${finish} />
            <button class="ghost" type="button" onClick=${() => select([])}>
              Clear selection
            </button>`
        }
      </div>`
    }
  `;
  return { toolbar, selection, selectable, finish };
}

/** @param {ResultProps} props - One group page */
function Results(props) {
  const { items, total, detail, admin, filters, page, size, change, apply } =
    props;
  const shown = props.decide ? decisionColumns : columns;
  const { toolbar, selection, selectable, finish } = useSelection(props);
  const groups = Array.from(
    Map.groupBy(items, i => i.groupId ?? i.id).values()
  );
  const filtered = Boolean(
    filters.search.trim() ||
    filters.project ||
    filters.category ||
    filters.severity
  );
  if (!items.length) {
    return html`<${Empty} title="No matching follow-ups"
      ><button type="button" onClick=${() => apply(defaults)}>
        Reset filters
      </button><//
    >`;
  }
  return html`${toolbar}
    <${DataTable}
      class="card flush table-wrap finding-table"
      caption="Review follow-ups"
      columns=${[selectable ? { class: 'select-cell', label: html`<span class="sr-only">Select</span>` } : null, ...shown]}
      footer=${!detail && html`<${Pagination} page=${page} size=${size} total=${total} change=${change} />`}
    >
      ${groups.map(members => html`<${FindingGroup} key=${members[0].groupId ?? members[0].id} members=${members} filtered=${filtered} selection=${selection} columnCount=${shown.length} decide=${props.decide} admin=${admin} detail=${detail} refresh=${finish} />`)}
    <//>`;
}

/** @param {{facets?:Record<string,string[]>, filters:typeof defaults,counts:Record<string,number>,apply:(changes:Partial<typeof defaults>)=>void}} props - Registry facets */
function FindingFilters({ facets, filters, counts, apply }) {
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
        maxlength="500"
        placeholder="Findings, files or work items"
        value=${filters.search}
        onInput=${(/** @type {Event} */ e) => apply({ search: /** @type {HTMLInputElement} */ (e.currentTarget).value })}
    /></label>
    ${facet('project', 'Project', facets?.project ?? [])}
    ${facet('category', 'Class', facets?.category ?? [])}
    ${facet('severity', 'Severity', facets?.severity ?? [])}
    <div class="policy-segments" role="group" aria-label="Status">
      ${statuses.map(status => html`<button class="small" type="button" aria-pressed=${filters.status === status} onClick=${() => apply({ status })}>${statusLabel(status)} (${counts[status] ?? 0})</button>`)}
    </div>
  <//>`;
}
/** @param {{review:any,agents?:number}} props - Daemon defaults, and what agents still have when nothing needs a person */
function EmptyRegistry({ review, agents }) {
  const off =
    review &&
    [
      !review.enabled ? 'Review autopilot is off' : '',
      review.enabled && review.paused ? 'Review autopilot is paused' : '',
      review.convergence === 'strict' ? 'Convergence mode is off' : '',
    ]
      .filter(Boolean)
      .join('. ');
  return html`<${Empty}
    icon="check"
    title=${agents === undefined ? 'No follow-ups yet' : 'Nothing needs you'}
  >
    <p>
      ${
        agents === undefined
          ? 'Defects a review finds and its change does not fix show up here.'
          : 'Serious security, data loss and upgrade problems show up here, and questions agents have.'
      }
    </p>
    ${Number(agents) > 0 && html`<p><a href=${href('/followups?view=agents')}>${agents} open for agents</a></p>`}
    ${off && html`<p>${off}. ${settings()}</p>`}
    <a href=${`${DOCS_URL}/review-convergence.md#follow-ups`}
      >How follow-ups work</a
    ><//
  >`;
}
