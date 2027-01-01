import { useRef, useState } from 'preact/hooks';

import { loopStatus } from '../components/autopilot.mjs';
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
import { Time } from '../components/ui/time.mjs';
import { api } from '../lib/api.mjs';
import { plural, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath, location } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { MAX_SEARCH } from './queue/query.mjs';
import { ViewRow, WithBoards, useWritten } from './tasks/boards.mjs';
import { LeftOut, NoTasks } from './tasks/empty.mjs';
import { TaskFilterBar, filterBy } from './tasks/filter-bar.mjs';
import { TasksHeader, WrittenDialogs } from './tasks/header.mjs';
import { ViewSwitch } from './tasks/planned-filters.mjs';
import { PlannedTasks } from './tasks/planned.mjs';
import { groupsShown } from './tasks/use-planned.mjs';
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
    goal: query.get('goal') ?? '',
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
 * The counts of the tabs, kept while another tab loads, or the tabs would jump.
 *
 * @param {any} tasks - The page of the issues' tab
 * @param {any} planned - The page of the written tasks
 * @param {number} grouped - The open tasks of goals, which that page leaves out
 * @returns {Record<string, number>} How many each tab has
 */
const useTabCounts = (tasks, planned, grouped) => {
  const counts = useRef(/** @type {Record<string, number>} */ ({}));

  if (tasks) {
    const states = tasks.counts;
    const all = Object.values(states).reduce((sum, count) => sum + count, 0);
    counts.current = { ...counts.current, ...states, all };
  }

  if (planned) {
    counts.current = { ...counts.current, planned: planned.open + grouped };
  }

  return counts.current;
};

/**
 * @param {ReturnType<typeof useWritten>} written - The written tasks
 * @param {TaskFilters} filters - The tab and the filters
 * @returns {number} How many open tasks of goals the list of the written ones
 * leaves out
 */
const groupedOpen = (written, filters) =>
  groupsShown(filters) ? (written.goals.data?.grouped.open ?? 0) : 0;

/**
 * The filters and the list of the tab shown.
 *
 * @param {{ written: ReturnType<typeof useWritten>, tasks: ReturnType<typeof useTasks> | null, projects?: any[], adding: any, setAdding: (adding: any) => void }}
 * props - The written tasks and boards, the tasks of issues when their tab
 * shows, the projects once loaded, and what the add dialog is open for
 * @returns {Markup} The content of the tab
 */
const TabContent = ({ written, tasks, projects, adding, setAdding }) => {
  const filters = written.filters;
  const shown = tasks ?? written.page;
  const listed = html`${
      !tasks && html`<${ViewRow} written=${written}><${ViewSwitch} /><//>`
    }
    ${shown.anchor}<${TaskFilterBar}
      filters=${filters}
      projects=${projects ?? []}
      board=${written.board}
      goals=${written.goals.data?.goals}
    />
    <${ErrorNotice} error=${shown.error} retry=${shown.reload} />
    ${
      tasks
        ? html`<${TaskTable}
              filters=${filters}
              tasks=${tasks}
              projects=${projects}
            />
            <${LeftOut} data=${tasks.data} />`
        : html`<${ErrorNotice}
              error=${written.error}
              retry=${written.reloadBoards}
            />
            <${PlannedTasks}
              filters=${filters}
              written=${written}
              projects=${projects}
              adding=${adding}
              onAdded=${() => setAdding(false)}
              onAddTask=${setAdding}
            />`
    }`;

  return tasks ? listed : html`<${WithBoards} written=${written}>${listed}<//>`;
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
  // A goal, when the new task is to go into it.
  const [adding, setAdding] = useState(/** @type {any} */ (false));
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const written = useWritten(asked, projects.data?.projects);
  // A board may leave the project filter of the address out.
  const filters = written.filters;
  /** @type {any[]} */
  const projectList = projects.data?.projects ?? [];
  const counts = useTabCounts(
    tasks.data,
    written.planned.data,
    groupedOpen(written, filters)
  );
  return html`<${TasksHeader}
      written=${isWritten}
      projects=${projectList}
      chosen=${filters.project}
      board=${written.board}
      onAdd=${() => setAdding(true)}
      onGoal=${() => written.setGoalDialog({})}
      onImported=${written.reload}
    />
    <${TabBar}
      label="Task states"
      value=${filters.state}
      onChange=${filterBy('state')}
      tabs=${TABS.map(tab => ({ ...tab, count: counts[tab.id] }))}
    />
    <${TabPanel} id=${filters.state} class="stack">
      <${TabContent}
        written=${written}
        tasks=${isWritten ? null : tasks}
        projects=${projects.data?.projects}
        adding=${adding}
        setAdding=${setAdding}
      />
    <//>
    ${
      isWritten &&
      html`<${WrittenDialogs}
        written=${written}
        projects=${projectList}
        chosen=${filters.project}
      />`
    }`;
};
