import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { may } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { PICKER_PAGE, Picker } from '../tasks/picker.mjs';
import { STATES } from '../tasks/states.mjs';
import { IssueLink } from '../tasks/task-meta.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {any} job - A job
 * @returns {(q: string, page: number, signal: AbortSignal) => Promise<{ items: any[], more: boolean }>}
 * Reads the open tasks of its project
 */
const tasksFor = job => async (q, page, signal) => {
  const offset = (page - 1) * PICKER_PAGE;
  const query = new URLSearchParams({
    project: job.projectId,
    state: 'open',
    limit: String(PICKER_PAGE),
    offset: String(offset),
    ...(q && { q }),
  });
  const { tasks, total } = await api.get(`/tasks/planned?${query}`, {
    signal,
  });

  return { items: tasks, more: offset + tasks.length < total };
};

/**
 * @param {{ job: any, onClose: () => void, onLinked: () => void }} props - The
 * job, how to close, and what follows a link
 * @returns {Markup} The search for the task to add it to
 */
const TaskPicker = ({ job, onClose, onLinked }) => {
  /** @param {any} task - The task chosen */
  const link = async task => {
    try {
      await api.post(`/tasks/planned/${task.id}/jobs`, { job: job.id });
      toast('Linked.', 'ok');
      onLinked();
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }
  };

  return html`<${Modal}
    open=${true}
    title="Add this job to a task"
    size="md"
    onClose=${onClose}
  >
    <p class="muted small">
      The task then follows the job's state. Nothing about the job changes.
    </p>
    <${Picker}
      label="Search tasks"
      placeholder="Title or text"
      load=${tasksFor(job)}
      empty="No open tasks in this project"
      row=${(/** @type {any} */ task) =>
        html`<li key=${task.id}>
          <${IssueLink} task=${task} /><span class="truncate"
            >${task.title}</span
          >
          <button
            type="button"
            class="small ghost"
            aria-label=${`Add to ${task.title}`}
            onClick=${() => link(task)}
          >
            Add
          </button>
        </li>`}
    />
  <//>`;
};

/**
 * Linking changes the task and the job, so it takes the right to steer and to
 * queue. A review or a job of the merge queue serves another one.
 *
 * @param {any} job - A job
 * @returns {boolean} Whether the viewer can add it to a task or take it out
 */
const mayLink = ({ projectId, kind, createdBy }) => {
  const project = { id: projectId };

  return (
    kind === 'agent' &&
    createdBy !== 'merge-queue' &&
    may('steer', project) &&
    may('queue', project)
  );
};

/**
 * The task a job counts for, and how to add it to one or take it out.
 *
 * @param {{ job: any }} props - The job
 * @returns {Markup} One line, or nothing
 */
export const JobTask = ({ job }) => {
  const [picking, setPicking] = useState(false);
  const resource = useResource(
    signal => api.get(`/tasks/planned?job=${job.id}`, { signal }),
    [job.id],
    { events: ['changed.task', 'job.*'] }
  );
  const [task] = resource.data?.tasks ?? [];
  const changes = mayLink(job);

  if (!resource.data || (!task && !changes)) {
    return null;
  }

  /** Takes the job out of its task. */
  const unlink = async () => {
    try {
      await api.del(`/tasks/planned/${task.id}/jobs/${job.id}`);
      toast('Unlinked.', 'ok');
    } catch (error) {
      toastError(/** @type {Error} */ (error));
    }

    await resource.reload();
  };
  const [words, tone] = STATES[task?.state] ?? ['', 'neutral'];

  return html`<div class="job-task control-row small" data-size="small">
    ${
      picking &&
      html`<${TaskPicker}
        job=${job}
        onClose=${() => setPicking(false)}
        onLinked=${() => {
          setPicking(false);
          void resource.reload();
        }}
      />`
    }
    ${
      task
        ? html`<span class="muted">Task</span>
            <a class="truncate" href=${href(`/tasks?task=${task.id}`)}
              >${task.title}</a
            >
            <${IssueLink} task=${task} />
            ${task.fromIssue && html`<${Badge}>From issue<//>`}
            <${Badge} tone=${tone}>${words}<//>
            ${
              changes &&
              task.jobLinked &&
              html`<button type="button" class="ghost" onClick=${unlink}>
                Unlink
              </button>`
            }`
        : html`<button type="button" onClick=${() => setPicking(true)}>
            Add to task
          </button>`
    }
  </div>`;
};
