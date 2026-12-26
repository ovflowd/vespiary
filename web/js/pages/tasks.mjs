import { useRef } from 'preact/hooks';

import { loopStatus } from '../components/autopilot.mjs';
import { ActionButton } from '../components/buttons/action-button.mjs';
import { SearchField } from '../components/fields/search-field.mjs';
import { SelectField } from '../components/fields/select-field.mjs';
import { Icon } from '../components/icons.mjs';
import { FilterBar } from '../components/list-controls.mjs';
import { safeHref } from '../components/markdown/urls.mjs';
import { ProjectLink } from '../components/project-link.mjs';
import { SkeletonText } from '../components/skeleton.mjs';
import { Snippet } from '../components/snippet.mjs';
import { TabBar } from '../components/tab-bar.mjs';
import { TabPanel } from '../components/tabs.mjs';
import { Toggletip } from '../components/tooltip.mjs';
import { JobTitle, TruncatedText } from '../components/truncated-text.mjs';
import { Badge } from '../components/ui/badge.mjs';
import { Card } from '../components/ui/card.mjs';
import { DataTable } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { Time } from '../components/ui/time.mjs';
import { api } from '../lib/api.mjs';
import { DOCS_URL } from '../lib/constants.mjs';
import { plural, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason } from '../lib/rights.mjs';
import { href, jobPath, location, navigate, setQuery } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { MAX_SEARCH } from './queue/query.mjs';
import { taskKey, useTasks } from './tasks/use-tasks.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */
/** @import { TaskFilters } from './tasks/use-tasks.mjs' */

const TABS = [
  { id: 'in-progress', label: 'In progress', icon: 'play' },
  { id: 'needs-attention', label: 'Needs attention', icon: 'alert' },
  { id: 'finished', label: 'Finished', icon: 'check' },
  { id: 'all', label: 'All', icon: 'layers' },
];

/** What the empty tabs say. */
const NONE = /** @type {Record<string, string>} */ ({
  'in-progress': 'Nothing is in progress',
  'needs-attention': 'Nothing needs attention',
  finished: 'No finished tasks',
});

/** What a job says that a merge queue has but has not landed. */
const LANDING = /** @type {Record<string, string>} */ ({
  moving: 'In the merge queue',
  paused: 'Merge queue is paused',
  undecided: 'Landing needs a decision',
  unverified: 'Landing not confirmed',
  failed: 'Landing failed',
});

/** Gives a job an issue, in lines that fit a phone. */
const LINK_COMMAND = String.raw`vespiary queue add -p web \
  --issue '#12' 'Fix it'`;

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
    state: TABS.find(tab => tab.id === state)?.id ?? 'in-progress',
    project: query.get('project') ?? '',
    q: (query.get('q') ?? '').trim().slice(0, MAX_SEARCH),
  };
};

/**
 * Changes a filter in the URL, back on the first page.
 *
 * @param {'state' | 'project' | 'q'} key - The filter
 * @returns {(value: string) => void} The change handler
 */
const filterBy = key => value => setQuery({ [key]: value, page: null });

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
 * How an issue becomes a task, when there is none.
 *
 * @param {{ noProjects: boolean }} props - Whether a project has to come first
 * @returns {Markup} The empty state
 */
const FirstTask = ({ noProjects }) => {
  if (noProjects) {
    return html`<${Empty} title="No tasks yet">
      <p>A task is an issue that a job works on.</p>
      <p>
        Import a project on the <a href=${href('/projects')}>Projects</a> page
        first, then queue a job for one of its issues.
      </p>
    <//>`;
  }

  return html`<${Empty} title="No tasks yet">
    <p>A task is an issue that a job works on.</p>
    <p>
      Choose Queue job and find the issue under Linked issues, or name it on the
      command line:
    </p>
    <${Snippet}
      compact
      caption="Queue a job for an issue"
      text=${LINK_COMMAND}
    />
    <p><a href=${`${DOCS_URL}/issues.md`}>How issues and jobs are linked</a></p>
  <//>`;
};

/**
 * Why a tab is empty.
 *
 * @param {{ filters: TaskFilters, data: any, noProjects: boolean }} props - The
 * tab, the filters, the answer, and whether there is no project yet
 * @returns {Markup} The empty state
 */
const NoTasks = ({ filters: { state, project, q }, data, noProjects }) => {
  if (data.total > 0) {
    return html`<${Empty} title="The Git host shows none of these issues"
      ><p>The project's Git account cannot read them.</p><//
    >`;
  }

  if (project || q) {
    return html`<${Empty} title="No matching tasks">
      ${
        q &&
        html`<p>
          The search looks in the issue's number and address and in the titles
          of its jobs, not in the issue's own title.
        </p>`
      }
      <button
        type="button"
        class="small"
        onClick=${() => setQuery({ project: null, q: null, page: null })}
      >
        Reset filters
      </button>
    <//>`;
  }

  if (Object.values(data.counts).some(Boolean)) {
    return html`<${Empty} title=${NONE[state]} />`;
  }

  return html`<${FirstTask} noProjects=${noProjects} />`;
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
 * What the table does not show, under it.
 *
 * @param {{ data: any }} props - The answer, once there is one
 * @returns {Markup} A note, if anything is left out
 */
const LeftOut = ({ data }) => {
  const refused = data?.tasks.length > 0 ? data.refused : 0;
  const notes = [
    refused === 1 &&
      "1 issue is left out: the project's Git account cannot read it.",
    refused > 1 &&
      `${refused} issues are left out: the project's Git account cannot read them.`,
    data?.truncated &&
      'This covers the newest 1,000 jobs with issues. Older jobs are not included.',
  ].filter(Boolean);

  return notes.length > 0
    ? html`<p class="muted small">${notes.join(' ')}</p>`
    : null;
};

/**
 * The issues that jobs work on, by how far the work got.
 *
 * @returns {Markup} The page
 */
export const TasksPage = () => {
  const filters = readFilters();
  const tasks = useTasks(filters);
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const projectList = projects.data?.projects ?? [];
  // Kept while another tab loads, or the tabs would jump.
  const counts = useRef(/** @type {Record<string, number>} */ ({}));

  if (tasks.data) {
    const { counts: states } = tasks.data;
    const all = Object.values(states).reduce((sum, count) => sum + count, 0);
    counts.current = { ...states, all };
  }

  return html`<${PageHeader}
      title="Tasks"
      description="The issues that jobs work on."
    >
      <${QueueJob} projects=${projectList} />
    <//>
    <${TabBar}
      label="Task states"
      value=${filters.state}
      onChange=${filterBy('state')}
      tabs=${TABS.map(tab => ({ ...tab, count: counts.current[tab.id] }))}
    />
    <${TabPanel} id=${filters.state} class="stack">
      ${tasks.anchor}<${FilterBar}>
        <${SelectField}
          label="Project"
          value=${filters.project}
          onChange=${filterBy('project')}
          options=${[
            { value: '', label: 'All projects' },
            ...projectList.map(({ name }) => ({ value: name, label: name })),
          ]}
        />
        <${SearchField}
          label="Search tasks"
          value=${filters.q}
          onChange=${filterBy('q')}
          placeholder="Issue number, address or job title"
          maxLength=${MAX_SEARCH}
        />
      <//>
      <${ErrorNotice} error=${tasks.error} retry=${tasks.reload} />
      <${TaskTable}
        filters=${filters}
        tasks=${tasks}
        projects=${projects.data?.projects}
      />
      <${LeftOut} data=${tasks.data} />
    <//>`;
};
