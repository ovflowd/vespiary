import { useRef } from 'preact/hooks';

import { ActionButton } from '../components/buttons/action-button.mjs';
import { confirmAction, Modal } from '../components/dialog.mjs';
import { FilteredEmpty } from '../components/filtered-empty.mjs';
import { EnqueueForm } from '../components/forms/enqueue-form.mjs';
import { HeldJobs } from '../components/held-jobs.mjs';
import { Icon } from '../components/icons.mjs';
import { Tabs } from '../components/tabs.mjs';
import { Card } from '../components/ui/card.mjs';
import { ACTIONS_COLUMN, DataTable } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api } from '../lib/api.mjs';
import { plural } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { mergeEntries, queueViews } from '../lib/merge-queue.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { useProjects } from '../lib/resources.mjs';
import {
  deniedReason,
  EVERY_PROJECT,
  isProjectLimited,
  may,
  QUEUE_OPERATORS,
} from '../lib/rights.mjs';
import { location, setQuery } from '../lib/router.mjs';
import {
  pageCheckState,
  selectionCheckbox,
} from '../lib/selection-checkbox.mjs';
import { status } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { JobBulk } from './queue/bulk.mjs';
import { HISTORY_STATES } from './queue/history.mjs';
import { JobRow } from './queue/job-row.mjs';
import { useJobs } from './queue/jobs.mjs';
import { MergePanel } from './queue/merge-panel.mjs';
import {
  ACTIVE_FILTER_STATES,
  filterChange,
  readQuery,
} from './queue/query.mjs';
import { QueueFilters } from './queue/queue-filters.mjs';
import { useSelection } from './queue/selection.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Selection } from './queue/selection.mjs' */
/** @import { QueueQuery } from './queue/query.mjs' */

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
 * The checkbox heading the selection column: picks or drops every job of the
 * page.
 *
 * @param {{ list: any[], selection: Selection }} props - The jobs shown and
 * the selection
 * @returns {Markup} The checkbox
 */
const SelectAll = ({ list, selection }) => {
  const picked = list.filter(job => selection.ids.has(job.id)).length;

  return selectionCheckbox({
    label: 'Select all jobs on this page',
    ...pageCheckState(list.length, picked),
    /**
     * Pick or clear the jobs shown on this page.
     * @param {Event & {currentTarget: HTMLInputElement}} event - Native change event
     * @returns {void} No value
     */
    onChange: event =>
      selection.pickAll(
        list.map(job => job.id),
        event.currentTarget.checked
      ),
  });
};

/**
 * The jobs table of a view; the history's rows can be picked.
 *
 * @param
 * {{ footer?: Markup, active: boolean, busy:boolean, list: any[], projects: any[], reload: () => void, selection?: Selection }}
 * props - Whether the active view is shown, the jobs, the projects, a reload
 * and, in the history, the selection
 * @returns {Markup} The table
 */
export const JobsTable = ({
  footer,
  active,
  busy,
  list,
  projects,
  reload,
  selection,
}) => {
  const byId = new Map(projects.map(item => [item.id, item]));
  const linked = list.some(job => job.links?.issues.length);

  const order = list.map(row => row.id);
  return html`<${DataTable}
    footer=${footer}
    busy=${busy}
    detail
    card=${true}
    class="jobs-table"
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
      linked ? 'Issues' : null,
      'Agent',
      active ? 'Created' : 'Finished',
      ACTIONS_COLUMN,
    ]}
  >
    ${list.map(
      job =>
        html`<${JobRow}
          key=${job.id}
          job=${job}
          active=${active}
          linked=${linked}
          project=${byId.get(job.projectId)}
          reload=${reload}
          selected=${selection?.ids.has(job.id) ?? false}
          onSelect=${selection?.pick}
          order=${order}
        />`
    )}
  <//>`;
};

/**
 * Cancels the waiting jobs of the active view: queued ones, or parked ones
 * when that filter is on. Off while a search narrows the list.
 *
 * @param
 * {{ clearable:number, name:string, project: string, state: string, searching: boolean, reload: () => Promise<void> }}
 * props - The jobs shown, the filters, whether a search is on, and a reload
 * @returns {Markup} The button
 */
const ClearButton = ({
  clearable,
  name,
  project,
  state,
  searching,
  reload,
}) => {
  const clearState = state === 'parked' ? 'parked' : 'queued';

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
 * {{ query: QueueQuery, jobs:ReturnType<typeof useJobs>['jobs'], projects:any[], selection: Selection, children?:Markup }}
 * props - The view and filters, the jobs resource, the projects and the
 * history's selection
 * @returns {Markup} The tab panel
 */
const JobsPanel = ({ query, jobs, projects, selection, children }) => {
  const { view, project, state, q } = query;
  const active = view === 'active';
  /** @type {any[]} */
  const list = jobs.data?.jobs ?? [];
  /** @type {{ current: HTMLInputElement | null }} */
  const search = useRef(null);
  /** Drops the search and hands focus to its emptied input. */
  const resetFilters = () => {
    setQuery({
      ...filterChange('q', ''),
      project: null,
      state: null,
      relation: null,
    });
    search.current?.focus();
  };

  return html`<div
    role="tabpanel"
    id=${`panel-${view}`}
    aria-labelledby=${`tab-${view}`}
    class="stack"
  >
    ${jobs.anchor} ${children}
    <${QueueFilters}
      projects=${projects}
      project=${project}
      state=${state}
      states=${active ? ACTIVE_FILTER_STATES : ['', ...HISTORY_STATES]}
      relation=${query.relation}
      q=${q}
      searchRef=${search}
    >
      <${MatchCount} view=${view} data=${jobs.data} />
    <//>
    <${ErrorNotice} error=${jobs.error} retry=${jobs.reload} />
    <${JobBulk}
      ...${{ query, list, selection, total: jobs.data?.total ?? 0, reload: jobs.reload }}
    />
    <${Loaded}
      empty=${!jobs.loading && !list.length}
      fallback=${html`<${Card}
        ><${NoJobs}
          q=${q}
          active=${active}
          filtered=${Boolean(q || project || state || query.relation)}
          onReset=${resetFilters}
      /><//>`}
    >
      <${JobsTable}
        footer=${jobs.footer}
        busy=${jobs.loading}
        active=${active}
        list=${list}
        projects=${projects}
        reload=${jobs.reload}
        selection=${selection.active ? selection : undefined}
      />
    <//>
  </div>`;
};

/**
 * The empty state of a view; of a search that found nothing, with a way out
 * of it.
 *
 * @param {{ q: string, active: boolean, filtered: boolean, onReset: () => void }} props - The
 * search, the view, and what drops the search
 * @returns {Markup} The empty state
 */
const NoJobs = ({ q, active, filtered, onReset }) => {
  if (!filtered) {
    return active
      ? html`<${Empty} title="The queue is empty"
          ><p>The orchestrator queues work here; you can too.</p><//
        >`
      : html`<${Empty} title="No finished jobs" />`;
  }

  const kind = active ? 'active' : 'finished';
  return html`<${FilteredEmpty}
    title=${q ? `No ${kind} jobs match “${q}”` : `No matching ${kind} jobs`}
    onReset=${onReset}
  />`;
};

/**
 * How many jobs the filters match, at the end of the filter bar.
 *
 * @param {{ view: string, data: any }} props - The view and the loaded jobs
 * @returns {Markup} The count, once loaded
 */
const MatchCount = ({ view, data }) => {
  if (!data) {
    return null;
  }
  const count = data.total;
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
    page: null,
  });

/**
 * Keep the queue-wide clear control, for who operates what the list covers,
 * outside selection mode.
 *
 * @param
 * {{ query: QueueQuery, projects:any[], jobs: { data: any, reload: () => Promise<void> }, selection: Selection }}
 * props - The view and filters, the jobs resource and the selection
 * @returns {Markup} The buttons
 */
const ClearQueueAction = ({ query, projects, jobs, selection }) => {
  const { state, q } = query;

  /** @type {any[]} */
  const list = jobs.data?.jobs ?? [];
  // The jobs shown for a project filter carry its resolved id.
  const project = query.project ? list[0]?.projectId : '';
  const name = projects.find(item => item.id === project)?.name ?? project;
  const where = project ? { id: project, name } : EVERY_PROJECT;
  if (
    selection.active ||
    (query.project && !project) ||
    !may('operate', where)
  ) {
    return null;
  }
  return html`<${ClearButton}
    name=${name}
    clearable=${jobs.data?.waiting ?? 0}
    project=${project}
    state=${state}
    searching=${Boolean(q || query.relation)}
    reload=${jobs.reload}
  />`;
};

/** @param {boolean} merging - Merge tab selected
 * @param {string} view - Current queue view
 * @param {any[]|undefined} lanes - Merge lanes
 * @returns {Markup} Tabs for switching queue views
 */
function queueTabs(merging, view, lanes) {
  return html`<${Tabs}
    label="Queue views"
    value=${merging ? 'merge' : view}
    onChange=${switchView}
    tabs=${queueViews(status.value?.jobs, lanes, may(QUEUE_OPERATORS))}
  />`;
}

/**
 * Closes the queue form.
 *
 * @returns {void} Nothing; the query drops the form.
 */
const closeForm = () => setQuery({ enqueue: null });

/**
 * Jobs for the swarm, in the order they will run, and the finished ones.
 *
 * @returns {Markup} The page
 */
export const QueuePage = () => {
  const query = readQuery();
  const projects = useProjects();
  /** @type {any[]} */
  const projectList = projects.data?.projects ?? [];
  const queueable = projectList.filter(item => !deniedReason('queue', item));
  const merging =
    may(QUEUE_OPERATORS) && location.value.query.get('view') === 'merge';
  // At `?enqueue=1`, so a link from elsewhere can open the form.
  const enqueueing =
    location.value.query.get('enqueue') === '1' && queueable.length > 0;
  const { key, jobs } = useJobs(query, merging);
  const merges = useMergeQueue();
  const entries = mergeEntries(merges.data);
  const selection = useSelection([key]);
  /** Closes the dialog and reloads. */
  const queued = () => {
    closeForm();
    void jobs.reload();
  };

  const actions = { projects: projectList, query, jobs, selection };
  const limited = isProjectLimited();
  let description = limited
    ? 'Your projects’ active jobs.'
    : 'Jobs running or waiting to run.';
  if (merging) {
    description = 'Changes in the queue to land.';
  } else if (query.view === 'history') {
    description = limited ? 'Your projects’ finished jobs.' : 'Finished jobs.';
  }

  return html`<${PageHeader} title="Queue" description=${description} />
    <${HeldJobs} />
    ${queueTabs(merging, query.view, merges.data)}
    ${
      merging
        ? html`<${MergePanel} projects=${projectList} resource=${merges} />`
        : html`<${JobsPanel}
            query=${query}
            jobs=${{ ...jobs, data: jobs.data && { ...jobs.data, jobs: jobs.data.jobs.map((/** @type {any} */ job) => ({ ...job, merge: entries.find(e => e.id === job.id) })) } }}
            projects=${projectList}
            selection=${selection}
          >
            <div class="row end control-row" data-size="medium">
              ${query.view === 'active' && html`<${ClearQueueAction} ...${actions} />`}
              <${ActionButton}
                class="primary"
                onClick=${() => setQuery({ enqueue: '1' })}
                disabled=${queueable.length === 0}
                denied=${deniedReason('queue')}
              >
                <${Icon} name="plus" />Queue job
              <//>
            </div>
          <//>`
    }
    <${EnqueueDialog}
      open=${enqueueing}
      projects=${queueable}
      onClose=${closeForm}
      onQueued=${queued}
    />`;
};
