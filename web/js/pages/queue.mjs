import { useEffect, useRef, useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { confirmAction, Modal } from '../components/dialog.mjs';
import { EnqueueForm } from '../components/forms/enqueue-form.mjs';
import { Icon } from '../components/icons.mjs';
import { Tabs } from '../components/tabs.mjs';
import {
  ACTIONS_COLUMN,
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { plural } from '../lib/format.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason, isAdmin, isProjectLimited } from '../lib/rights.mjs';
import { setQuery } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import {
  DeleteButtons,
  HISTORY_STATES,
  HistoryPager,
} from './queue/history.mjs';
import { JobRow } from './queue/job-row.mjs';
import {
  ACTIVE_FILTER_STATES,
  filterChange,
  jobsParams,
  readQuery,
} from './queue/query.mjs';
import { QueueFilters } from './queue/queue-filters.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { QueueQuery } from './queue/query.mjs' */

const VIEW_TABS = [
  { id: 'active', label: 'Active' },
  { id: 'history', label: 'History' },
];

/**
 * The jobs of a view: the queue in run order, or a page of finished jobs.
 *
 * @param {QueueQuery} query - View, filters and history cursor
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any>} GET /queue or GET /jobs
 */
const loadJobs = (query, signal) => {
  const params = jobsParams(query);

  return query.view === 'active'
    ? api.get(`/queue?${params}`, { signal })
    : api.get(`/jobs?${params}`, { signal });
};

/** Why clearing the queue is off while a search narrows the list. */
const SEARCH_BLOCKS_CLEAR =
  'Clear the search first: this cancels every waiting job of the project, not only the ones found.';

/**
 * Cancels every queued (or parked) job, of one project or all, after a typed
 * confirmation.
 *
 * @param {{ project: string, name: string, state: string }} options - Project
 * filter, its name and which state to clear
 * @returns {Promise<boolean>} False when the user backed out
 */
const clearQueue = async ({ project, name, state }) => {
  const filter = { state, ...(project ? { project } : {}) };
  const data = await api.post('/queue/clear', { ...filter, preview: true });
  const ok = await confirmAction({
    title: project ? `Clear the queue of ${name}?` : 'Clear the whole queue?',
    body: `${project ? `Project ID: ${project}. ` : ''}${plural(data.count, `${state} job`)} will be cancelled. Running jobs keep running.`,
    confirmLabel: 'Clear queue',
    danger: true,
    typed: 'clear',
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/queue/clear', {
    ...filter,
    expected: data.expected,
  });
  toast(`Cancelled ${plural(result?.cancelled ?? 0, 'job')}.`, 'ok');

  return true;
};

/**
 * @typedef {object} Selection
 * @property {Set<string>} ids - The picked jobs
 * @property {(id: string, on: boolean) => void} pick - Picks or drops one
 * @property {(ids: string[], on: boolean) => void} pickAll - Picks or drops
 * the jobs of a page
 */

/**
 * The checkbox heading the selection column: picks or drops every job of the
 * page.
 *
 * @param {{ list: any[], selection: Selection }} props - The jobs shown and
 * the selection
 * @returns {Markup} The checkbox
 */
const SelectAll = ({ list, selection }) => {
  const picked = list.filter(job => selection.ids.has(job.id)).length;

  return html`<input
    type="checkbox"
    aria-label="Select every job on this page"
    checked=${list.length > 0 && picked === list.length}
    indeterminate=${picked > 0 && picked < list.length}
    onChange=${(/** @type {any} */ event) =>
      selection.pickAll(
        list.map(job => job.id),
        event.currentTarget.checked
      )}
  />`;
};

/**
 * The jobs table of a view; the history's rows can be picked.
 *
 * @param
 * {{ active: boolean, list: any[], projects: any[], reload: () => void, selection?: Selection }}
 * props - Whether the active view is shown, the jobs, the projects, a reload
 * and, in the history, the selection
 * @returns {Markup} The table
 */
const JobsTable = ({ active, list, projects, reload, selection }) => {
  /** @param {string} id - A project id */
  const projectName = id => projects.find(item => item.id === id)?.name ?? id;

  return html`<${DataTable}
    card=${true}
    caption=${active ? 'Active jobs' : 'Finished jobs'}
    columns=${[
      selection
        ? {
            label: html`<${SelectAll} list=${list} selection=${selection} />`,
            class: 'select-cell',
          }
        : null,
      active ? { label: '#', class: 'num' } : null,
      'Job',
      'Project',
      'State',
      'Agent',
      active ? 'Created' : 'Finished',
      ACTIONS_COLUMN,
    ]}
  >
    ${list.map(
      job =>
        html`<${JobRow}
          job=${job}
          active=${active}
          project=${projectName(job.projectId)}
          reload=${reload}
          selected=${selection?.ids.has(job.id) ?? false}
          onSelect=${selection?.pick}
        />`
    )}
  <//>`;
};

/**
 * Cancels the waiting jobs of the active view: queued ones, or parked ones
 * when that filter is on. Off while a search narrows the list.
 *
 * @param
 * {{ list: any[], project: string, name:string, state: string, searching: boolean, reload: () => Promise<void> }}
 * props - The jobs shown, the filters, whether a search is on, and a reload
 * @returns {Markup} The button
 */
const ClearButton = ({ list, project, name, state, searching, reload }) => {
  const clearState = state === 'parked' ? 'parked' : 'queued';
  const clearable = list.some(job => job.state === clearState);
  /** Clears the queue, then reloads. */
  const clear = async () => {
    const cleared = await clearQueue({ project, state: clearState, name });
    if (cleared) {
      void reload();
    }
  };

  return html`<${ActionButton}
    class="danger"
    onClick=${clear}
    disabled=${!clearable}
    denied=${searching ? SEARCH_BLOCKS_CLEAR : null}
  >
    <${Icon}
      name="trash"
    />${clearState === 'parked' ? 'Clear parked' : 'Clear queue'}
  <//>`;
};

/**
 * The filters and the jobs of the view, or its empty state; the history pages
 * and can be picked from.
 *
 * @param
 * {{ query: QueueQuery, jobs: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }, projects: any[], selection: Selection }}
 * props - The view and filters, the jobs resource, the projects and the
 * history's selection
 * @returns {Markup} The tab panel
 */
const JobsPanel = ({ query, jobs, projects, selection }) => {
  const { view, project, state, q } = query;
  const active = view === 'active';
  /** @type {any[]} */
  const list = jobs.data?.jobs ?? [];
  /** @type {{ current: HTMLInputElement | null }} */
  const search = useRef(null);
  /** Drops the search and hands focus to its emptied input. */
  const clearSearch = () => {
    setQuery(filterChange('q', ''));
    search.current?.focus();
  };

  return html`<div
    role="tabpanel"
    id=${`panel-${view}`}
    aria-labelledby=${`tab-${view}`}
    class="stack"
  >
    <${QueueFilters}
      projects=${projects}
      project=${project}
      state=${state}
      states=${active ? ACTIVE_FILTER_STATES : ['', ...HISTORY_STATES]}
      q=${q}
      searchRef=${search}
    >
      <${MatchCount} view=${view} data=${jobs.data} />
    <//>
    <${ErrorNotice} error=${jobs.error} retry=${jobs.reload} />
    <${Loaded}
      loading=${jobs.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}
        ><${NoJobs} q=${q} active=${active} onClear=${clearSearch}
      /><//>`}
    >
      <${JobsTable}
        active=${active}
        list=${list}
        projects=${projects}
        reload=${jobs.reload}
        selection=${active || !isAdmin() ? undefined : selection}
      />
      ${active ? null : html`<${HistoryPager} page=${jobs.data} />`}
    <//>
  </div>`;
};

/**
 * The empty state of a view; of a search that found nothing, with a way out
 * of it.
 *
 * @param {{ q: string, active: boolean, onClear: () => void }} props - The
 * search, the view, and what drops the search
 * @returns {Markup} The empty state
 */
const NoJobs = ({ q, active, onClear }) => {
  if (!q) {
    return active
      ? html`<${Empty} title="The queue is empty"
          ><p>The orchestrator queues work here; you can too.</p><//
        >`
      : html`<${Empty} title="No finished jobs" />`;
  }

  return html`<${Empty}
    title=${`No ${active ? 'active' : 'finished'} jobs match “${q}”`}
  >
    <p class="muted">
      The search looks in each job's title, prompt, id and branch, within the
      project and state picked.
    </p>
    <button type="button" class="small" onClick=${onClear}>
      Show all ${active ? 'active' : 'finished'} jobs
    </button>
  <//>`;
};

/**
 * A copy of a set with ids added or removed.
 *
 * @param {Set<string>} ids - The set
 * @param {string[]} changed - The ids to add or remove
 * @param {boolean} on - Add them, else remove them
 * @returns {Set<string>} The new set
 */
const toggled = (ids, changed, on) => {
  const next = new Set(ids);
  for (const id of changed) {
    if (on) {
      next.add(id);
    } else {
      next.delete(id);
    }
  }

  return next;
};

/**
 * The picked jobs of the history, dropped whenever the page or the filters
 * change.
 *
 * @param {unknown[]} deps - What starts a new selection
 * @returns {Selection} The selection
 */
const useSelection = deps => {
  const [ids, setIds] = useState(() => new Set(/** @type {string[]} */ ([])));
  useEffect(() => setIds(new Set()), deps);

  return {
    ids,
    /**
     * Picks or drops one job.
     *
     * @param {string} id - The job
     * @param {boolean} on - Pick it, else drop it
     * @returns {void}
     */
    pick: (id, on) => setIds(current => toggled(current, [id], on)),
    /**
     * Picks or drops several jobs.
     *
     * @param {string[]} all - The jobs
     * @param {boolean} on - Pick them, else drop them
     * @returns {void}
     */
    pickAll: (all, on) => setIds(current => toggled(current, all, on)),
  };
};

/**
 * Goes back to the first page of the history when a later page comes back
 * empty, as after deleting every job on it.
 *
 * @param {QueueQuery} query - The view and the cursors
 * @param {any} data - The loaded page
 * @returns {void}
 */
const useEmptyPageReset = ({ view, before, after }, data) => {
  const emptied = Boolean(
    view === 'history' && (before || after) && data?.jobs.length === 0
  );
  useEffect(() => {
    if (emptied) {
      setQuery({ before: null, after: null });
    }
  }, [emptied]);
};

/**
 * How many jobs the filters match, at the end of the filter bar.
 *
 * @param {{ view: string, data: any }} props - The view and the loaded jobs
 * @returns {Markup} The count, once loaded
 */
const MatchCount = ({ view, data }) => {
  // Right after a switch of views the resource still holds the other view's
  // response: GET /jobs counts in `total`, GET /queue has none.
  const history = typeof data?.total === 'number';
  if (!data || history !== (view === 'history')) {
    return null;
  }

  const count = history ? data.total : data.jobs.length;
  const text = plural(count, view === 'active' ? 'job' : 'finished job');

  return html`<span class="muted small">${text}</span>`;
};

/**
 * The dialog that queues a job: project, prompt and the job options.
 *
 * @param
 * {{ open: boolean, projects: any[], onClose: () => void, onQueued: () => void }}
 * props - Whether the dialog is open, projects to pick from, the close handler,
 * and what to do after queueing
 * @returns {Markup} The dialog
 */
const EnqueueDialog = ({ open, projects, onClose, onQueued }) =>
  html`<${Modal}
    open=${open}
    title="Queue a job"
    onClose=${onClose}
    wide=${true}
  >
    ${open ? html`<${EnqueueForm} projects=${projects} onDone=${onQueued} onCancel=${onClose} />` : null}
  <//>`;

/**
 * Shows another view, with its own state filter, from its first page.
 *
 * @param {string} next - The view's id
 * @returns {void}
 */
const switchView = next =>
  setQuery({
    view: next === 'active' ? null : next,
    state: null,
    before: null,
    after: null,
  });

/**
 * The page header's bulk actions: clearing the queue in the active view,
 * deleting finished jobs in the history. Both are an owner's.
 *
 * @param
 * {{ query: QueueQuery, projects:any[], jobs: { data: any, reload: () => Promise<void> }, selection: Selection }}
 * props - The view and filters, the jobs resource and the selection
 * @returns {Markup} The buttons
 */
const HeaderActions = ({ query, projects, jobs, selection }) => {
  const { view, state, q } = query;
  if (!isAdmin()) {
    return null;
  }

  /** @type {any[]} */
  const list = jobs.data?.jobs ?? [];
  // The jobs shown for a project filter carry its resolved id.
  const project = query.project ? list[0]?.projectId : '';
  const name = projects.find(item => item.id === project)?.name ?? project;
  if (query.project && !project) {
    return null;
  }
  if (view === 'active') {
    return html`<${ClearButton}
      list=${list}
      name=${name}
      project=${project}
      state=${state}
      searching=${Boolean(q)}
      reload=${jobs.reload}
    />`;
  }

  // Picked jobs that left the page (deleted or changed elsewhere) no longer
  // count.
  const selected = list
    .filter(job => selection.ids.has(job.id))
    .map(job => job.id);
  /** Drops the selection and reloads after a delete. */
  const deleted = () => {
    selection.pickAll(selected, false);
    void jobs.reload();
  };

  return html`<${DeleteButtons}
    selected=${selected}
    name=${name}
    total=${jobs.data?.total ?? 0}
    project=${project}
    state=${state}
    searching=${Boolean(q)}
    onDeleted=${deleted}
  />`;
};

/**
 * Jobs for the swarm, in the order they will run, and the finished ones.
 *
 * @returns {Markup} The page
 */
export const QueuePage = () => {
  const query = readQuery();
  const { view, project, state, q, before, after } = query;
  const [enqueueing, setEnqueueing] = useState(false);
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const projectList = projects.data?.projects ?? [];
  const queueable = projectList.filter(item => !deniedReason('queue', item));
  const jobs = useResource(
    signal => loadJobs(query, signal),
    [view, project, state, q, before, after],
    { events: ['job.*', 'queue.*'] }
  );
  const selection = useSelection([view, project, state, q, before, after]);
  useEmptyPageReset(query, jobs.data);
  /** Closes the dialog and reloads. */
  const queued = () => {
    setEnqueueing(false);
    void jobs.reload();
  };

  return html`<${PageHeader}
      title="Queue"
      description=${
        isProjectLimited()
          ? 'Jobs of your projects, in the order they will run.'
          : 'Jobs for the swarm, in the order they will run.'
      }
    >
      <${HeaderActions}
        ...${{ projects: projectList, query, jobs, selection }}
      />
      <${ActionButton}
        class="primary"
        onClick=${() => setEnqueueing(true)}
        disabled=${queueable.length === 0}
        denied=${deniedReason('queue')}
      >
        <${Icon} name="plus" />Queue job
      <//>
    <//>
    <${Tabs}
      label="Queue views"
      value=${view}
      onChange=${switchView}
      tabs=${VIEW_TABS}
    />
    <${JobsPanel}
      query=${query}
      jobs=${jobs}
      projects=${projectList}
      selection=${selection}
    />
    <${EnqueueDialog}
      open=${enqueueing}
      projects=${queueable}
      onClose=${() => setEnqueueing(false)}
      onQueued=${queued}
    />`;
};
