import { useState } from 'preact/hooks';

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
import { location, setQuery } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { JobRow } from './queue/job-row.mjs';
import { QueueFilters } from './queue/queue-filters.mjs';

/** @import { Markup } from '../types.d.ts' */

/** @typedef {{ view: 'active' | 'history', project: string, state: string }} QueueQuery */

const HISTORY_STATES = ['succeeded', 'failed', 'cancelled'];

const VIEW_TABS = [
  { id: 'active', label: 'Active' },
  { id: 'history', label: 'History' },
];

/**
 * The jobs of a view: the queue in run order, or finished jobs.
 *
 * @param {QueueQuery} query - View and filters
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<any>} GET /queue or GET /jobs
 */
const loadJobs = ({ view, project, state }, signal) => {
  const params = new URLSearchParams();
  if (project) {
    params.set('project', project);
  }

  if (view === 'active') {
    if (state) {
      params.set('state', state);
    }

    return api.get(`/queue?${params}`, { signal });
  }

  for (const item of state ? [state] : HISTORY_STATES) {
    params.append('state', item);
  }

  params.set('limit', '200');

  return api.get(`/jobs?${params}`, { signal });
};

/**
 * Cancels every queued (or parked) job, of one project or all, after a typed
 * confirmation.
 *
 * @param {{ project: string, state: string, count: number }} options - Project
 * filter, which state to clear, and how many jobs that is
 * @returns {Promise<boolean>} False when the user backed out
 */
const clearQueue = async ({ project, state, count }) => {
  const ok = await confirmAction({
    title: project
      ? `Clear the queue of ${project}?`
      : 'Clear the whole queue?',
    body: `${plural(count, `${state} job`)} will be cancelled. Running jobs keep running.`,
    confirmLabel: 'Clear queue',
    danger: true,
    typed: 'clear',
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/queue/clear', {
    state,
    ...(project ? { project } : {}),
  });
  toast(`Cancelled ${plural(result?.cancelled ?? 0, 'job')}.`, 'ok');

  return true;
};

/**
 * The jobs table of a view.
 *
 * @param
 * {{ active: boolean, list: any[], projects: any[], reload: () => void }} props
 * - Whether the active view is shown, the jobs, the projects and a reload
 * @returns {Markup} The table
 */
const JobsTable = ({ active, list, projects, reload }) => {
  /** @param {string} id - A project id */
  const projectName = id => projects.find(item => item.id === id)?.name ?? id;

  return html`<${DataTable}
    class="card flush table-wrap"
    caption=${active ? 'Active jobs' : 'Finished jobs'}
    columns=${[
      active ? { label: '#', class: 'num' } : null,
      'Job',
      'Project',
      'State',
      'Priority',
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
        />`
    )}
  <//>`;
};

/**
 * Reads the view and filters from the URL.
 *
 * @returns {QueueQuery} View, project and state
 */
const readQuery = () => {
  const query = location.value.query;

  return {
    view: query.get('view') === 'history' ? 'history' : 'active',
    project: query.get('project') ?? '',
    state: query.get('state') ?? '',
  };
};

/**
 * Cancels the waiting jobs of the view: queued ones, or parked ones when that
 * filter is on.
 *
 * @param
 * {{ list: any[], active: boolean, project: string, state: string, reload: () => Promise<void> }}
 * props - The jobs shown, whether the active view is shown, the filters, and a
 * reload
 * @returns {Markup} The button
 */
const ClearButton = ({ list, active, project, state, reload }) => {
  const clearState = state === 'parked' ? 'parked' : 'queued';
  const clearable = active
    ? list.filter(job => job.state === clearState).length
    : 0;
  /** Clears the queue, then reloads. */
  const clear = async () => {
    const cleared = await clearQueue({
      project,
      state: clearState,
      count: clearable,
    });
    if (cleared) {
      void reload();
    }
  };

  return html`<${ActionButton}
    class="danger"
    onClick=${clear}
    disabled=${clearable === 0}
  >
    ${clearState === 'parked' ? 'Clear parked' : 'Clear queue'}
  <//>`;
};

/**
 * The jobs of the view, or its empty state.
 *
 * @param
 * {{ view: string, jobs: { data: any, error: Error | null, loading: boolean, reload: () => Promise<void> }, projects: any[] }}
 * props - The view, the jobs resource and the projects
 * @returns {Markup} The tab panel
 */
const JobsPanel = ({ view, jobs, projects }) => {
  const active = view === 'active';
  /** @type {any[]} */
  const list = jobs.data?.jobs ?? [];

  return html`<div
    role="tabpanel"
    id=${`panel-${view}`}
    aria-labelledby=${`tab-${view}`}
  >
    <${ErrorNotice} error=${jobs.error} retry=${jobs.reload} />
    <${Loaded}
      loading=${jobs.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}><${Empty} title=${active ? 'The queue is empty' : 'No finished jobs yet'}>${active ? html`<p>The orchestrator queues work here; you can too.</p>` : null}<//><//>`}
    >
      <${JobsTable}
        active=${active}
        list=${list}
        projects=${projects}
        reload=${jobs.reload}
      />
    <//>
  </div>`;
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
 * Jobs for the swarm, in the order they will run, and the finished ones.
 *
 * @returns {Markup} The page
 */
export const QueuePage = () => {
  const query = readQuery();
  const { view, project, state } = query;
  const [enqueueing, setEnqueueing] = useState(false);
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const projectList = projects.data?.projects ?? [];
  const jobs = useResource(
    signal => loadJobs(query, signal),
    [view, project, state],
    { events: ['job.*', 'queue.*'] }
  );
  /** Closes the dialog and reloads. */
  const queued = () => {
    setEnqueueing(false);
    void jobs.reload();
  };

  return html`<${PageHeader}
      title="Queue"
      description="Jobs for the swarm, in the order they will run."
    >
      <${ClearButton}
        list=${jobs.data?.jobs ?? []}
        active=${view === 'active'}
        project=${project}
        state=${state}
        reload=${jobs.reload}
      />
      <button
        type="button"
        class="primary"
        onClick=${() => setEnqueueing(true)}
        disabled=${projectList.length === 0}
      >
        <${Icon} name="plus" />Queue job
      </button>
    <//>
    <${Tabs}
      label="Queue views"
      value=${view}
      onChange=${(/** @type {string} */ next) => setQuery({ view: next === 'active' ? null : next, state: null })}
      tabs=${VIEW_TABS}
    />
    <${QueueFilters}
      projects=${projectList}
      project=${project}
      state=${state}
      states=${view === 'active' ? ['', 'queued', 'leased', 'running', 'parked'] : ['', ...HISTORY_STATES]}
    />
    <${JobsPanel} view=${view} jobs=${jobs} projects=${projectList} />
    <${EnqueueDialog}
      open=${enqueueing}
      projects=${projectList}
      onClose=${() => setEnqueueing(false)}
      onQueued=${queued}
    />`;
};
