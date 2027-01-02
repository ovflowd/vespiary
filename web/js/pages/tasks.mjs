import { useState } from 'preact/hooks';

import { loopStatus } from '../components/autopilot.mjs';
import { ActionButton } from '../components/buttons/action-button.mjs';
import { safeHref } from '../components/markdown/urls.mjs';
import { ProjectLink } from '../components/project-link.mjs';
import { SkeletonText } from '../components/skeleton.mjs';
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
import { deniedReason } from '../lib/rights.mjs';
import { href, jobPath, location } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { MAX_SEARCH } from './queue/query.mjs';
import { BoardTabs, EVERY_TASK, useWritten } from './tasks/boards.mjs';
import { LeftOut, NoTasks } from './tasks/empty.mjs';
import { TaskFilterBar } from './tasks/filter-bar.mjs';
import { TaskGroup } from './tasks/group.mjs';
import { TasksHeader, WrittenDialogs } from './tasks/header.mjs';
import { addIssueTask } from './tasks/issue-dialog.mjs';
import { PlannedTasks, useOpened } from './tasks/planned.mjs';
import { taskKey, useTasks } from './tasks/use-tasks.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { TaskFilters } from './tasks/use-tasks.mjs' */

const ISSUE_COLUMNS = [
  'Issue',
  'Job',
  'Project',
  'State',
  { label: 'Last activity', class: 'nowrap' },
  'Task',
];

const ISSUES = new Set([
  'issues',
  'in-progress',
  'needs-attention',
  'finished',
  'all',
]);

/** What a job says that a merge queue has but has not landed. */
const LANDING = /** @type {Record<string, string>} */ ({
  moving: 'In the merge queue',
  paused: 'Merge queue is paused',
  undecided: 'Landing needs a decision',
  unverified: 'Landing not confirmed',
  failed: 'Landing failed',
});

/**
 * Reads the tab and the filters from the URL.
 *
 * @returns {TaskFilters} The tab and the filters
 */
const readFilters = () => {
  const { query } = location.value;
  const state = query.get('state');
  const fallback = state === 'goals' ? 'goals' : 'planned';

  return {
    state: ISSUES.has(state ?? '') ? 'issues' : fallback,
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
    >${state === 'needs-attention' ? 'Needs you' : sentenceCase(state.replaceAll('-', ' '))}<//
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
 * @param {{ task: any, project: any, onOpen:(task:any)=>void,reload:()=>unknown }} props - The task, its
 * project, and how to open or add it
 * @returns {Markup} The table row
 */
const TaskRow = ({ task, project, onOpen, reload }) => {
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
    <td class="nowrap"><${TaskState} task=${task} /></td>
    <td class="small nowrap"><${Time} at=${task.lastActivityAt} /></td>
    <td class="actions-cell">
      ${
        task.taskId
          ? html`<${ActionButton}
              class="small"
              opensDialog
              onClick=${() => onOpen({ id: task.taskId })}
              >Open task<//
            >`
          : html`<${ActionButton}
              class="small"
              disabled=${!project || task.issueState === 'closed'}
              denied=${deniedReason('request', project)}
              onClick=${async () => {
                await addIssueTask(project.name, task);
                await reload();
              }}
              >Add as task<//
            >`
      }
    </td>
  </tr>`;
};

/**
 * The tasks of a tab, or why there are none.
 *
 * @param
 * {{ filters: TaskFilters, tasks: ReturnType<typeof useTasks>, open:(task:any)=>void, projects?: any[] }}
 * props - The tab and the filters, the page of tasks, and the projects once
 * they are loaded
 * @returns {Markup} The table
 */
const TaskTable = ({ filters, tasks, projects, open }) => {
  const { data, loading, footer, reload } = tasks;
  const [done, setDone] = useState(false);

  if (!loading && !data) {
    return null;
  }

  if (data && !data.tasks.length) {
    return html`<${EmptyIssues}
      filters=${filters}
      data=${data}
      projects=${projects}
      footer=${footer}
    />`;
  }
  if (loading) {
    return html`<${DataTable}
      busy
      card
      detail
      caption="Issues"
      columns=${ISSUE_COLUMNS}
    />`;
  }
  return html`<${Card} flush class="issue-groups table-wrap"
    ><div class="page-scroll">
      ${issueGroups(data).map(
        ({ state, label, rows }) =>
          html`<${IssueGroup}
            key=${state}
            ...${{ state, label, rows, open, reload, projects, done, setDone }}
          />`
      )}
    </div>
    ${footer}<//
  >`;
};

/**
 * @param {{ written: ReturnType<typeof useWritten>, issues: ReturnType<typeof useTasks> }} props - The board and discovery reads
 * @returns {Markup} Read failures and their retries, even when discovered off-tab
 */
const TaskReadErrors = ({ written, issues }) => {
  const { filters, goals } = written;
  const shown = filters.state === 'planned' ? written.page : null;
  return html`
    <${ErrorNotice} error=${written.error} retry=${written.reloadBoards} />
    <${ErrorNotice} error=${shown?.error} retry=${shown?.reload} />
    <${ErrorNotice}
      title="Could not load Goals"
      error=${goals.error}
      retry=${goals.reload}
    />
    <${ErrorNotice}
      title="Could not load Issues"
      error=${issues.error}
      retry=${issues.reload}
    />
  `;
};

/** @returns {Markup} The Tasks page */
export const TasksPage = () => {
  const [adding, setAdding] = useState(/** @type {any} */ (false));
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  const written = useWritten(readFilters(), projects.data?.projects);
  const { filters, board, goals } = written;
  const issues = filters.state === 'issues';
  const tasks = useTasks(filters);
  const editor = useOpened(goals.data?.goals ?? []);
  const value =
    filters.state === 'planned' ? (board?.id ?? EVERY_TASK) : filters.state;
  const projectList = projects.data?.projects ?? [];
  /** @returns {Promise<unknown>} Refresh tasks after an import */
  const refresh = () => Promise.all([written.reload(), tasks.reload()]);
  return html`<${TasksHeader}
      projects=${projectList}
      chosen=${filters.project}
      board=${board}
      onAdd=${() => setAdding(true)}
      onGoal=${() => written.setGoalDialog({})}
      onImported=${refresh}
    />
    <${BoardTabs} written=${written} issues=${tasks} value=${value} />
    <${TabPanel} id=${value} class="stack">
      ${issues && tasks.anchor}
      <${TaskFilterBar}
        filters=${filters}
        projects=${projectList}
        board=${board}
        goals=${goals.data?.goals}
      />

      <${TaskReadErrors} written=${written} issues=${tasks} />
      ${
        issues &&
        html`<${TaskTable}
            filters=${filters}
            tasks=${tasks}
            open=${editor.open}
            projects=${projects.data?.projects}
          />
          <${LeftOut} data=${tasks.data} /> `
      }
      <${PlannedTasks}
        filters=${filters}
        written=${{ ...written, reload: refresh }}
        editor=${editor}
        projects=${projects.data?.projects}
        adding=${adding}
        onAdded=${() => setAdding(false)}
        onAddTask=${setAdding}
      />
    <//>
    <${WrittenDialogs}
      written=${written}
      projects=${projectList}
      chosen=${filters.project}
    /> `;
};

/**
 * @param {any} data - The page of job-linked issues
 * @returns {{state:string,label:string,rows:any[]}[]} Nonempty groups
 */
const issueGroups = data => {
  return Object.entries({
    'in-progress': 'In progress',
    'needs-attention': 'Needs you',
    finished: 'Done',
  })
    .map(([state, label]) => ({
      state,
      label,
      rows:
        data?.tasks.filter((/** @type {any} */ task) => task.state === state) ??
        [],
    }))
    .filter(group => group.rows.length);
};

/**
 * @param {{filters:TaskFilters,data:any,projects?:any[],footer:Markup}} props - The empty page
 * @returns {Markup} Why the list has no rows
 */
const EmptyIssues = ({ filters, data, projects, footer }) =>
  html`<${Card}
    ><${NoTasks}
      filters=${filters}
      data=${data}
      noProjects=${projects?.length === 0}
    />${footer}<//
  >`;

/**
 * @param {{state:string,label:string,rows:any[],projects?:any[],open:(task:any)=>void,reload:()=>unknown,done:boolean,setDone:(show:boolean)=>void}} props - Issue rows and the disclosure kept across pages
 * @returns {Markup} Issues with the same status
 */
const IssueGroup = ({
  state,
  label,
  rows,
  projects,
  open,
  reload,
  done,
  setDone,
}) =>
  html`<${TaskGroup}
    label=${label}
    total=${rows.length}
    folded=${state === 'finished' && !done}
    onToggle=${state === 'finished' ? setDone : undefined}
  >
    <${DataTable}
      class="table-wrap stacked-table task-table"
      detail
      caption=${`Issues · ${label}`}
      columns=${ISSUE_COLUMNS}
    >
      ${rows.map(
        (/** @type {any} */ task) =>
          html`<${TaskRow}
            key=${taskKey(task)}
            task=${task}
            project=${projects?.find(item => item.id === task.projectId)}
            onOpen=${open}
            reload=${reload}
          />`
      )}
    <//><//
  >`;
