import { useEffect, useRef, useState } from 'preact/hooks';

import { FilteredEmpty } from '../components/filtered-empty.mjs';
import { Icon } from '../components/icons.mjs';
import { Pagination } from '../components/pagination/pagination.mjs';
import { RowAction } from '../components/row-actions.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { ACTIONS_COLUMN, DataTable } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { DOCS_URL } from '../lib/constants.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { pageAllowed } from '../lib/rights.mjs';
import { href, location, setQuery } from '../lib/router.mjs';
import {
  selectionCheckbox,
  useSelectMode,
} from '../lib/selection-checkbox.mjs';
import { toastError } from '../lib/toast.mjs';
import { useDebounced } from '../lib/use-poll.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { FindingActions, maySteer } from './followups/actions.mjs';
import { CleanUps } from './followups/cleanup.mjs';
import { followupEvents } from './followups/events.mjs';
import { defaults, filterFindings } from './followups/filters.mjs';
import { FindingGroup, occurrences } from './followups/finding-row.mjs';
import { JobRequestHost } from './followups/job-request.mjs';
import { FindingFilters } from './followups/toolbar.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { FindingSelection } from './followups/finding-row.mjs' */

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
/** Link to the daemon review policy, in a sentence.
 * @returns {Markup} A link to review settings
 */
const settings = () =>
  pageAllowed('/settings')
    ? html`<a href=${href('/settings/swarm/review')}>Settings → Review</a>`
    : 'An owner or admin can change that in the settings.';

/**
 * @param {{id?:string}} props - Optional registry record
 * @returns {Markup} The requested finding or the selected follow-up registry
 */
export function FollowupsPage({ id }) {
  const view =
    location.value.query.get('view') === 'agents' ? 'agents' : 'person';
  return id
    ? html`<${Detail} key=${id} id=${id} />`
    : html`<${Registry} key=${view} view=${view} />`;
}

/**
 * @param {{view:string,open?:{person:number,agents:number}}} props - Who acts on the follow-ups shown
 * @returns {Markup} Tabs for switching among follow-up views
 */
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

/** Keep typed text mounted while the result page changes.
 * @returns {{
 * filters: { search: string; project: string; category: string; severity:
 * string; status: string };
 * page: number;
 * size: number;
 * apply: (values: Partial<typeof defaults>) => void;
 * change: (target: number, limit: number) => void
 * }} URL-backed filters, page size, and navigation controls
 */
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

/**
 * @param {URLSearchParams} params - Filters for a compact selection
 * @returns {Promise<ReturnType<typeof occurrences>>} The individual finding
 * occurrences across all pages
 */
async function loadSelection(params) {
  const result = await api.get(`/followups?grouped=selection&${params}`);
  return result.items.flatMap(occurrences);
}

/**
 * @param {{id?:string,reload:()=>void}} props - Registry navigation
 * @returns {Markup} The follow-up heading and contextual actions
 */
function Header({ id, reload }) {
  return html`<${PageHeader}
    title="Follow-ups"
    description="Defects that reviews and agents found and that no change fixed yet. Agents work through them. You decide only what they cannot."
  >
    ${id ? html`<a href=${href('/followups')}>All follow-ups</a>` : pageAllowed('/settings') && html`<a class="button" href=${href('/settings/swarm/review')}><${Icon} name="settings" />Review settings</a>`}
    <${RowAction}
      labelled
      icon="refresh"
      label="Refresh"
      title="Refresh"
      onClick=${reload}
  /><//>`;
}

/**
 * @param {{id:string}} props - One follow-up, with its evidence open
 * @returns {Markup} The selected finding with loading and error feedback
 */
function Detail({ id }) {
  const query = useQuery();
  const { data, error, loading, reload } = useResource(
    signal => api.get(`/followups/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: followupEvents }
  );
  return html`<${Header} id=${id} reload=${reload} />
    <${ErrorNotice} error=${error} />
    <${JobRequestHost}>
      ${loading && html`<${Placeholder} />`}
      ${data && html`<${Results} ...${query} items=${[data]} total=${1} detail=${true} refresh=${reload} selectAll=${() => []} />`}
    <//>`;
}

/** Keep the columns while records load.
 * @param {{decide?:boolean}} props - Whether they wait for a person
 * @returns {Markup} An empty findings table with loading state
 */
const Placeholder = ({ decide }) =>
  html`<${DataTable}
    caption="Review follow-ups"
    columns=${decide ? decisionColumns : columns}
    card
    busy
  />`;

/**
 * @param {{count:number}} props - Review decisions outside the registry
 * @returns {Markup} A link to waiting review loops when their count is positive
 */
const WaitingLoops = ({ count }) =>
  count > 0 &&
  html`<p>
    <a href=${href('/review-loops')}
      >See ${plural(count, 'review loop')} waiting for a decision</a
    >
  </p>`;

/**
 * @param {{view:string}} props - Who acts on the follow-ups shown
 * @returns {Markup} The selected registry with its filters and findings
 */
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
    { events: followupEvents }
  );
  useClamp(query, data?.total);
  const empty = data?.facets?.project.length === 0;
  return html`<${Header} reload=${reload} />
    <${Views} view=${view} open=${data?.open} />
    <${ErrorNotice} error=${error} />
    <${JobRequestHost}
      ><${TabPanel} id=${view} class="stack">
        ${view === 'agents' && html`<${AgentTools} query=${query} data=${data} empty=${empty} refresh=${reload} />`}
        ${loading && html`<${Placeholder} decide=${view === 'person'} />`}
        ${view === 'person' && html`<${WaitingLoops} count=${data?.waitingLoops} />`}
        ${empty && html`<${EmptyRegistry} waiting=${data.waitingLoops} review=${data.review} agents=${view === 'agents' ? undefined : data.open?.agents} />`}
        ${data && !empty && search === filters.search && html`<${Results} key=${String(params)} ...${query} items=${data.items} total=${data.total} detail=${false} decide=${view === 'person'} refresh=${reload} selectAll=${() => loadSelection(params)} />`}
      <//><//
    >`;
}

/** What a person needs to steer the agents, and to look things up.
 * @param {{query:ReturnType<typeof useQuery>,data:any,empty:boolean,refresh:()=>void}} props - Loaded page
 * @returns {Markup} Cleanup controls and the notice for waiting reviews
 */
const AgentTools = ({ query, data, empty, refresh }) => html`
  ${data?.cleanUps && html`<${CleanUps} items=${data.cleanUps} automatic=${data.review?.autoCleanUp} refresh=${refresh} />`}
  ${!empty && html`<${FindingFilters} ...${query} facets=${data?.facets} counts=${data?.counts ?? {}} />`}
`;

/**
 * @param {{items:any[],detail?:any,review?:any,refresh:()=>void}} props - In-memory registry for previews
 * @returns {Markup} The findings table or an empty state for the current view
 */
export function FollowupsList({ items, detail, review, refresh }) {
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
  return html`<${JobRequestHost}>
    ${
      !items.length && !detail
        ? html`<${EmptyRegistry} review=${review} />`
        : html`<div class="stack">
            ${!detail && html`<${FindingFilters} ...${query} facets=${facets} counts=${counts} />`}
            <${Results}
              key=${JSON.stringify(query)}
              ...${query}
              items=${detail ? [detail] : visible}
              total=${groups.length}
              detail=${Boolean(detail)}
              refresh=${refresh}
              selectAll=${() => rows}
            />
          </div>`
    }
  <//>`;
}

/** @typedef {ReturnType<typeof useQuery> & {items:any[],total:number,detail:boolean,decide?:boolean,refresh:()=>void,selectAll:()=>any[]|Promise<any[]>}} ResultProps */

/** A selection ended meanwhile stays ended, however late the answer is.
 * @param {ResultProps['selectAll']} load - Every match
 * @param {{current:number}} session - Counts ended selections
 * @param {(rows:any[],every:boolean)=>void} choose - Replace the selection
 * @returns {Promise<void>} Resolves after the answer or its error */
async function loadEvery(load, session, choose) {
  const started = session.current;
  try {
    const all = await load();
    if (started === session.current) {
      choose(all, true);
    }
  } catch (error) {
    if (started === session.current) {
      toastError(error);
    }
  }
}

/**
 * @param
 * {{ selected: any[], matching: any[], range: ReturnType<typeof useSelectMode>['range'], choose: (next: any[]) => void, selectable: boolean }}
 * state - What is chosen and can be
 * @returns {(members: any[]) => {checked: boolean; partial: boolean; toggle:
 * ((event:MouseEvent) => void) | null}} Full or partial selection state of a
 * page, group or single finding, and the available toggle
 */
function selectionOf({ selected, matching, range, choose, selectable }) {
  const checked = new Set(selected.map(i => i.id));

  return members => {
    const count = members.filter(i => checked.has(i.id)).length;
    const full = count > 0 && count === members.length;
    return {
      checked: full,
      partial: count > 0 && !full,
      toggle:
        selectable && members.length > 0 && members.every(maySteer)
          ? event => {
              const order = matching.map(i => i.id);
              const span = range(order, members[0]?.id, event.shiftKey);
              const ids = new Set([...span, ...members.map(i => i.id)]);
              const targets =
                span.length > 1 ? matching.filter(i => ids.has(i.id)) : members;
              choose([
                ...selected.filter(i => !ids.has(i.id)),
                ...(full ? [] : targets),
              ]);
            }
          : null,
    };
  };
}

/**
 * @param {ResultProps} props - Selection scope
 * @returns {{
 * toolbar: Markup;
 * selection: (members: FindingSelection[]) => {checked: boolean; partial:
 * boolean; toggle: ((event:MouseEvent) => void) | null};
 * selectable: boolean;
 * finish: () => void
 * }} The selection toolbar and controls for marking or clearing findings
 */
function useSelection(props) {
  const { items, detail, filters, total, size, refresh, selectAll } = props;
  const [{ selected, complete }, setSelection] = useState({
    selected: /** @type {any[]} */ ([]),
    complete: false,
  });
  /** @param {any[]} next - Chosen findings
   * @param {boolean} [every] - Whether they are all that match
   * @returns {void} No value
   */
  const choose = (next, every = false) =>
    setSelection({ selected: next, complete: every });
  const session = useRef(0);
  const { active, enter, clear, range } = useSelectMode(() => {
    session.current += 1;
    choose([]);
  }, []);
  const matching = items
    .filter(i => i.matches !== false && maySteer(i))
    .flatMap(occurrences);
  const permitted = matching.length > 0 && !detail && filters.status === 'Open';
  const selectable = permitted && active;
  /** Clear a snapshot once its actions have run. */
  const finish = () => {
    clear();
    refresh();
  };
  /** Select past this page.
   * @returns {Promise<void>} Resolves once loaded */
  const everything = () =>
    loadEvery(
      async () => {
        const found = await selectAll();
        return found.filter(maySteer);
      },
      session,
      choose
    );
  const selection = selectionOf({
    selected,
    matching,
    range,
    choose,
    selectable,
  });
  const scope = selection(matching);
  const page = html`<label class="check"
    >${selectionCheckbox({ checked: scope.checked, indeterminate: scope.partial, onChange: scope.toggle })}Select
    page</label
  >`;
  const toolbar =
    permitted &&
    html`<${FindingActions}
      items=${selected}
      refresh=${finish}
      bulk=${{ page, enter: active ? undefined : enter, clear, everything: total > size && !complete ? everything : undefined }}
    />`;
  return { toolbar, selection, selectable, finish };
}

/**
 * @param {ResultProps} props - One group page
 * @returns {Markup} Finding rows with selection controls, or the matching empty
 * state
 */
function Results(props) {
  const { items, total, detail, filters, page, size, change, apply } = props;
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
    return filtered
      ? html`<${FilteredEmpty}
          title="No matching follow-ups"
          onReset=${() => apply(defaults)}
        />`
      : html`<${Empty} title="No follow-ups yet" />`;
  }
  return html`${toolbar}
    <${DataTable}
      class="card flush table-wrap finding-table"
      caption="Review follow-ups"
      columns=${[selectable ? { class: 'select-cell', label: html`<span class="sr-only">Select</span>` } : null, ...shown]}
      footer=${!detail && html`<${Pagination} page=${page} size=${size} total=${total} change=${change} />`}
    >
      ${groups.map(members => html`<${FindingGroup} key=${members[0].groupId ?? members[0].id} members=${members} filtered=${filtered} selection=${selection} columnCount=${shown.length} decide=${props.decide} detail=${detail} selectable=${selectable} refresh=${finish} />`)}
    <//>`;
}

/**
 * @param {{review:any,agents?:number,waiting?:number}} props - Daemon defaults, and what agents still have when nothing needs a person
 * @returns {Markup} The empty registry message for the selected follow-up view
 */
function EmptyRegistry({ review, agents, waiting }) {
  const title = waiting ? 'No follow-up decisions' : 'Nothing needs you';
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
    title=${agents === undefined ? 'No follow-ups yet' : title}
  >
    <p>
      ${
        agents === undefined
          ? 'Defects a review finds and its change does not fix show up here.'
          : 'Serious security, data loss and upgrade problems show up here, with questions agents have and what two tries did not fix.'
      }
    </p>
    ${Number(agents) > 0 && html`<p><a href=${href('/followups?view=agents')}>${agents} open for agents</a></p>`}
    ${off && html`<p>${off}. ${settings()}</p>`}
    <a href=${`${DOCS_URL}/review-convergence.md#follow-ups`}
      >How follow-ups work</a
    ><//
  >`;
}
