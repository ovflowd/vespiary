import { Modal } from '../../components/dialog.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { Picker } from './picker.mjs';
import { IssueLink } from './task-meta.mjs';
import { taskRights } from './task-rights.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ job: any, action?: { words: string, label: string, run: () => unknown } }}
 * props - A job, and what can be done with it here
 * @returns {Markup} Its row
 */
const JobRow = ({ job, action }) =>
  html`<li>
    <${StateBadge} state=${job.state} />
    <a class="truncate" href=${href(jobPath(job.id))}>${job.title}</a>
    ${
      action &&
      html`<button
        type="button"
        class="small ghost"
        aria-label=${action.label}
        onClick=${action.run}
      >
        ${action.words}
      </button>`
    }
  </li>`;

/**
 * @param {any} task - A task
 * @returns {(q: string, page: number, signal: AbortSignal) => Promise<{ items: any[], more: boolean }>}
 * Reads the jobs that could be added to it
 */
const freeJobs = task => async (q, page, signal) => {
  const query = new URLSearchParams({ q, page: String(page) });
  const answer = await api.get(`/tasks/planned/${task.id}/jobs?${query}`, {
    signal,
  });

  return { items: answer.jobs, more: answer.more };
};

/**
 * The jobs of a task, and for whoever may change both, the search that adds one.
 *
 * @param {{ task: any, canLink: boolean, change: (request: () => Promise<any>, words: string) => unknown }}
 * props - The task with its jobs, whether the viewer may link, and how to
 * change them
 * @returns {Markup} The lists
 */
const Jobs = ({ task, canLink, change }) => {
  const older = task.jobCount - task.jobs.length;
  /**
   * @param {any} job - A job of the task
   * @returns {Markup} Its row
   */
  const row = job => {
    /** @returns {unknown} Once it is out */
    const run = () =>
      change(
        () => api.del(`/tasks/planned/${task.id}/jobs/${job.id}`),
        'Unlinked.'
      );
    const action = { words: 'Unlink', label: `Unlink ${job.title}`, run };

    return html`<${JobRow}
      key=${job.id}
      job=${job}
      action=${canLink && job.linked ? action : undefined}
    />`;
  };
  /**
   * @param {any} job - A job of the project
   * @returns {Markup} Its row
   */
  const found = job => {
    /** @returns {unknown} Once it is in */
    const run = () =>
      change(
        () => api.post(`/tasks/planned/${task.id}/jobs`, { job: job.id }),
        'Linked.'
      );

    return html`<${JobRow}
      key=${job.id}
      job=${job}
      action=${{ words: 'Link', label: `Link ${job.title}`, run }}
    />`;
  };

  return html`${
    task.jobs.length === 0
      ? html`<p class="muted">No jobs yet.</p>`
      : html`<ul class="task-rows">
          ${task.jobs.map(row)}
        </ul>`
  }
  ${older > 0 && html`<p class="muted small">And ${plural(older, 'older job')}.</p>`}
  ${
    canLink &&
    html`<h3>Link a job</h3>
      <p class="muted small">
        The task follows its newest job that changes files. Linking changes
        nothing about the job or who may approve it.
      </p>
      <${Picker}
        key=${task.revision}
        label="Search jobs"
        placeholder="Title or id"
        load=${freeJobs(task)}
        row=${found}
        empty="No jobs to link"
      />`
  }`;
};

/**
 * @param {{ id: string, projects: any[], onClose: () => void }} props - The
 * task, the projects, and how to close
 * @returns {Markup} Its jobs, in a dialog
 */
export const JobsDialog = ({ id, projects, onClose }) => {
  const resource = useResource(
    signal => api.get(`/tasks/planned/${id}`, { signal }),
    [id],
    { events: ['changed.task', 'job.*', 'merge.updated'] }
  );
  const task = resource.data?.task;
  const project = projects.find(item => item.id === task?.projectId);
  /**
   * @param {() => Promise<any>} request - A change of the task's jobs
   * @param {string} words - What to say once done
   */
  const change = async (request, words) => {
    try {
      const answer = await request();
      resource.replace(answer);
      toast(words, 'ok');
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }
  };

  return html`<${Modal}
    open=${true}
    title=${task ? `Jobs of ${task.title}` : 'Jobs of a task'}
    size="md"
    onClose=${onClose}
  >
    <${IssueLink} task=${task} />
    <${ErrorNotice} error=${resource.error} retry=${resource.reload} />
    ${!task && resource.loading && html`<${SkeletonText} />`}
    ${
      task &&
      html`<${Jobs}
        task=${task}
        canLink=${taskRights(task, project).start}
        change=${change}
      />`
    }
  <//>`;
};
