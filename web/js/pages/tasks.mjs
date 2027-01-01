import { useRef, useState } from 'preact/hooks';

import { loopStatus } from '../components/autopilot.mjs';
import { ActionButton } from '../components/buttons/action-button.mjs';
import { Icon } from '../components/icons.mjs';
import { safeHref } from '../components/markdown/urls.mjs';
import { ProjectLink } from '../components/project-link.mjs';
import { SkeletonText } from '../components/skeleton.mjs';
import { TabBar } from '../components/tab-bar.mjs';
import { TabPanel } from '../components/tabs.mjs';
import { Toggletip } from '../components/tooltip.mjs';
import { JobTitle, TruncatedText } from '../components/truncated-text.mjs';
import { Badge } from '../components/ui/badge.mjs';
import { Card } from '../components/ui/card.mjs';
import { DataTable } from '../components/ui/data-table.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { Time } from '../components/ui/time.mjs';
import { api } from '../lib/api.mjs';
import { plural, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason } from '../lib/rights.mjs';
import { href, jobPath, location, navigate } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { MAX_SEARCH } from './queue/query.mjs';
import { issuesOnto } from './tasks/board-add.mjs';
import {
  BoardDialogs,
  ViewRow,
  WithBoards,
  projectsOf,
  useWritten,
} from './tasks/boards.mjs';
import { LeftOut, NoTasks } from './tasks/empty.mjs';
import { TaskFilterBar, filterBy } from './tasks/filter-bar.mjs';
import { IssueDialog } from './tasks/issue-dialog.mjs';
import { ViewSwitch } from './tasks/planned-filters.mjs';
import { PlannedTasks } from './tasks/planned.mjs';
import { taskKey, useTasks } from './tasks/use-tasks.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { TaskFilters } from './tasks/use-tasks.mjs' */

const TABS = [
  { id: 'planned', label: 'Planned', icon: 'tasks' },
  { id: 'in-progress', label: 'In progress', icon: 'play' },
  { id: 'needs-attention', label: 'Needs attention', icon: 'alert' },
  { id: 'finished', label: 'Finished', icon: 'check' },
  { id: 'all', label: 'All', icon: 'layers' },
];

/** What a job says that a merge queue has but has not landed. */
const LANDING = /** @type {Record<string, string>} */ ({
  moving: 'In the merge queue',
  paused: 'Merge queue is paused',
  undecided: 'Landing needs a decision',
  unverified: 'Landing not confirmed',
  failed: 'Landing failed',
});

/** The states whose tab holds more than one kind of row. */
const MIXED = new Set(['finished', 'all']);

/**
 * Reads the tab and the filters from the URL.
 *
 * @returns {TaskFilters} The tab and the filters
 */
const readFilters = () => {
  const { query } = location.value;
  const state = query.get('state');

  return {
    state: TABS.find(tab => tab.id === state)?.id ?? 'planned',
    project: query.get('project') ?? '',
    q: (query.get('q') ?? '').trim().slice(0, MAX_SEARCH),
  };
};

/**
 * Where a job stands: in the merge queue, else in its review once it ran.
 * Landing can end the review as superseded, which then says nothing.
 *
 * @param {any} job - A job of a task
 * @returns {string} A few words
 */
const jobStatus = ({ state, reviewStatus, landing }) => {
  if (LANDING[landing]) {
    return LANDING[landing];
  }

  return state === 'succeeded' && reviewStatus && landing !== 'landed'
    ? loopStatus({ status: reviewStatus })
    : sentenceCase(state);
};

/**
 * The state as a badge.
 *
 * @param {{ task: any }} props - The task
 * @returns {Markup} The badge
 */
const TaskState = ({ task: { state, landed } }) => {
  if (landed) {
    return html`<${Badge} tone="ok">Landed<//>`;
  }

  if (landed === false) {
    return html`<${Badge}
      detail="The work is finished, but the merge queue did not land it. It may have landed another way."
      >Not landed<//
    >`;
  }

  const tone = /** @type {Record<string, Tone>} */ ({
    'in-progress': 'info',
    'needs-attention': 'warn',
    finished: 'ok',
  })[state];

  return html`<${Badge} tone=${tone}
    >${sentenceCase(state.replaceAll('-', ' '))}<//
  >`;
};

/**
 * The job the task's state comes from, where it stands, and a button that lists
 * the others.
 *
 * @param {{ task: any }} props - The task
 * @returns {Markup} The two lines
 */
const TaskJob = ({ task: { jobs, jobCount } }) => {
  const [main, ...others] = jobs;
  const older = jobCount - jobs.length;

  return html`<div class="job-line">
      <${JobTitle}
        job=${{ title: main.title }}
        href=${href(jobPath(main.id))}
      />
    </div>
    <div class="queue-job-meta small muted">
      <span>${jobStatus(main)}</span>
      ${
        jobCount > 1 &&
        html`<${Toggletip}
          label=${`Show ${plural(jobCount - 1, 'more job')}`}
          icon=${`+${jobCount - 1}`}
          triggerClass="queue-job-more"
        >
          <dl class="job-more">
            ${others.map(
              (/** @type {any} */ job) =>
                html`<dt>${jobStatus(job)}</dt>
                  <dd>
                    <a class="truncate" href=${href(jobPath(job.id))}
                      >${job.title}</a
                    >
                  </dd>`
            )}
            ${
              older > 0 &&
              html`<dt>Older</dt>
                <dd>${plural(older, 'job')}</dd>`
            }
          </dl>
        <//>`
      }
    </div>`;
};

/**
 * One issue and how far the work on it got.
 *
 * @param {{ task: any, project: any, mixed: boolean }} props - The task, its
 * project, and whether the row says which state it is in
 * @returns {Markup} The table row
 */
const TaskRow = ({ task, project, mixed }) => {
  const { key, title, issueState } = task;
  const detail = title
    ? issueState && sentenceCase(issueState)
    : 'Details unavailable';
  const name = title ?? `#${key}`;

  return html`<tr>
    <td class="job-title">
      <div class="job-line">
        <${TruncatedText} text=${name}>
          <a
            href=${safeHref(task.url)}
            target="_blank"
            rel="noopener noreferrer"
            >${name}</a
          >
        <//>
      </div>
      <div class="queue-job-meta small muted">
        ${task.loading ? html`<${SkeletonText} count=${1} label="" />` : html`<span>${[title && `#${key}`, detail].filter(Boolean).join(' · ')}</span>`}
      </div>
    </td>
    <td class="job-title" data-label="Job">
      <${TaskJob} task=${task} />
    </td>
    <td class="job-project">
      <${ProjectLink} project=${project} fallback=${task.projectId} />
    </td>
    ${mixed && html`<td class="nowrap"><${TaskState} task=${task} /></td>`}
    <td class="small nowrap"><${Time} at=${task.lastActivityAt} /></td>
  </tr>`;
};

/**
 * Opens the queue form, on the Queue page, which needs a project.
 *
 * @param {{ projects: any[] }} props - The projects
 * @returns {Markup} The button
 */
const QueueJob = ({ projects }) =>
  html`<${ActionButton}
    class="primary"
    disabled=${!projects.some(project => !deniedReason('queue', project))}
    denied=${deniedReason('queue')}
    onClick=${() => navigate('/queue?enqueue=1')}
  >
    <${Icon} name="plus" />Queue job
  <//>`;

/**
 * The tasks of a tab, or why there are none.
 *
 * @param
 * {{ filters: TaskFilters, tasks: ReturnType<typeof useTasks>, projects?: any[] }}
 * props - The tab and the filters, the page of tasks, and the projects once
 * they are loaded
 * @returns {Markup} The table
 */
const TaskTable = ({ filters, tasks, projects }) => {
  const { data, loading, footer } = tasks;

  if (!loading && !data) {
    return null;
  }

  if (data && !data.tasks.length) {
    return html`<${Card}
      ><${NoTasks}
        filters=${filters}
        data=${data}
        noProjects=${projects?.length === 0}
      />${footer}<//
    >`;
  }

  const mixed = MIXED.has(filters.state);

  return html`<${DataTable}
    class="card flush table-wrap stacked-table task-table"
    card=${loading}
    detail
    busy=${loading}
    footer=${footer}
    caption="Tasks"
    columns=${['Issue', 'Job', 'Project', mixed ? 'State' : null, { label: 'Last activity', class: 'nowrap' }]}
  >
    ${data?.tasks.map(
      (/** @type {any} */ task) =>
        html`<${TaskRow}
          key=${taskKey(task)}
          task=${task}
          project=${projects?.find(item => item.id === task.projectId)}
          mixed=${mixed}
        />`
    )}
  <//>`;
};

/**
 * What the tab shown adds: tasks, or a job for an issue.
 *
 * @param {{ planned: boolean, projects: any[], onAdd: () => void, onImport: () => void }}
 * props - The tab, the projects, and how to add a task or some from issues
 * @returns {Markup} The buttons
 */
const AddButtons = ({ planned, projects, onAdd, onImport }) => {
  if (!planned) {
    return html`<${QueueJob} projects=${projects} />`;
  }

  const denied = !projects.some(project => !deniedReason('request', project));

  return html`<${ActionButton}
      opensDialog=${true}
      disabled=${denied}
      denied=${deniedReason('request')}
      onClick=${onImport}
    >
      From issues
    <//>
    <${ActionButton}
      class="primary"
      opensDialog=${true}
      disabled=${denied}
      denied=${deniedReason('request')}
      onClick=${onAdd}
    >
      <${Icon} name="plus" />Add task
    <//>`;
};

/**
 * The title of the page and what the tab shown adds, with the dialog of the
 * open issues.
 *
 * @param {{ written: boolean, projects: any[], chosen: string, board: any, onAdd: () => void, onImported: () => unknown }}
 * props - Whether the written tasks show, the projects, the one the list
 * shows, the board shown, how to add a task, and what follows adding some from
 * issues
 * @returns {Markup} The header
 */
const TasksHeader = ({
  written,
  projects,
  chosen,
  board,
  onAdd,
  onImported,
}) => {
  const [importing, setImporting] = useState(false);
  /** Closes the dialog and reads what it added. */
  const close = () => {
    setImporting(false);
    void onImported();
  };

  // On a board filled by hand, what is added goes on it.
  const onto = board?.membership === 'added' && board.editable ? board : null;

  return html`<${PageHeader}
      title="Tasks"
      description="What you want done, and the issues that jobs work on."
    >
      <${AddButtons}
        planned=${written}
        projects=${projects}
        onAdd=${onAdd}
        onImport=${() => setImporting(true)}
      />
    <//>
    ${
      importing &&
      html`<${IssueDialog}
        projects=${projectsOf(onto, projects)}
        chosen=${chosen}
        ...${onto && issuesOnto(onto)}
        onClose=${close}
      />`
    }`;
};

/**
 * The counts of the tabs, kept while another tab loads, or the tabs would jump.
 *
 * @param {any} tasks - The page of the issues' tab
 * @param {any} planned - The page of the written tasks
 * @returns {Record<string, number>} How many each tab has
 */
const useTabCounts = (tasks, planned) => {
  const counts = useRef(/** @type {Record<string, number>} */ ({}));

  if (tasks) {
    const states = tasks.counts;
    const all = Object.values(states).reduce((sum, count) => sum + count, 0);
    counts.current = { ...counts.current, ...states, all };
  }

  if (planned) {
    counts.current = { ...counts.current, planned: planned.open };
  }

  return counts.current;
};

/**
 * The tasks somebody wrote down, and the issues that jobs work on by how far
 * the work got.
 *
 * @returns {Markup} The page
 */
export const TasksPage = () => {
  const asked = readFilters();
  const isWritten = asked.state === 'planned';
  const tasks = useTasks(asked);
  const [adding, setAdding] = useState(false);
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const written = useWritten(asked, projects.data?.projects);
  // A board may leave the project filter of the address out.
  const filters = written.filters;
  /** @type {any[]} */
  const projectList = projects.data?.projects ?? [];
  const counts = useTabCounts(tasks.data, written.planned.data);
  const shown = isWritten ? written.page : tasks;
  const listed = html`${
      isWritten && html`<${ViewRow} written=${written}><${ViewSwitch} /><//>`
    }
    ${shown.anchor}<${TaskFilterBar}
      filters=${filters}
      projects=${projectList}
      board=${written.board}
    />
    <${ErrorNotice} error=${shown.error} retry=${shown.reload} />
    ${
      isWritten
        ? html`<${ErrorNotice}
              error=${written.error}
              retry=${written.reloadBoards}
            />
            <${PlannedTasks}
              filters=${filters}
              written=${written}
              projects=${projects.data?.projects}
              adding=${adding}
              onAdded=${() => setAdding(false)}
            />`
        : html`<${TaskTable}
              filters=${filters}
              tasks=${tasks}
              projects=${projects.data?.projects}
            />
            <${LeftOut} data=${tasks.data} />`
    }`;

  return html`<${TasksHeader}
      written=${isWritten}
      projects=${projectList}
      chosen=${filters.project}
      board=${written.board}
      onAdd=${() => setAdding(true)}
      onImported=${written.reload}
    />
    <${TabBar}
      label="Task states"
      value=${filters.state}
      onChange=${filterBy('state')}
      tabs=${TABS.map(tab => ({ ...tab, count: counts[tab.id] }))}
    />
    <${TabPanel} id=${filters.state} class="stack">
      ${isWritten ? html`<${WithBoards} written=${written}>${listed}<//>` : listed}
    <//>
    ${isWritten && html`<${BoardDialogs} written=${written} projects=${projectList} />`}`;
};
