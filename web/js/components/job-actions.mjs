import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason, isAdmin } from '../lib/rights.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { PriorityButton } from './job-priority.mjs';
import { JobModelButton } from './model-picker.mjs';
import { RowActions } from './row-actions.mjs';

/** @import { Markup } from '../types.d.ts' */

const MOVES = /** @type {const} */ ([
  ['top', 'Move to top'],
  ['up', 'Move up'],
  ['down', 'Move down'],
  ['bottom', 'Move to bottom'],
]);

/**
 * A move past a job of another priority takes its priority, so the order
 * changes the way it was asked (`move` in src/services/queue/order.mjs).
 */
const MOVE_NOTE = 'Passing a job of another priority takes its priority.';

/** States in which a job's priority can still change. */
const WAITING = new Set(['queued', 'parked']);

/** States from which a job can be retried. */
const RETRYABLE = new Set(['failed', 'parked', 'cancelled']);

/** States in which a job can be cancelled. */
const CANCELLABLE = new Set(['queued', 'leased', 'running', 'parked']);

/**
 * States of a finished job, which can be rerun as a new job or deleted from
 * the history.
 */
const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

/**
 * Cancels a job after a confirmation that says whether a running agent is
 * stopped.
 *
 * @param {any} job - The job
 * @returns {Promise<boolean>} False when the user backed out
 */
const cancelJob = async job => {
  const ok = await confirmAction({
    title: `Cancel “${job.title}”?`,
    body:
      job.state === 'running'
        ? 'Vespiary stops the running agent (SIGTERM, then SIGKILL after 10 s).'
        : null,
    confirmLabel: 'Cancel job',
    danger: true,
  });
  if (ok) {
    await api.post(`/jobs/${encodeURIComponent(job.id)}/cancel`, {});
  }

  return ok;
};

/**
 * Deletes a finished job from the history after a confirmation.
 *
 * @param {any} job - The job
 * @returns {Promise<boolean>} False when the user backed out
 */
const deleteJob = async job => {
  const ok = await confirmAction({
    title: `Delete “${job.title}”?`,
    body: 'This deletes the job, its logs and its result. Its token usage still counts in the usage totals.',
    confirmLabel: 'Delete job',
    danger: true,
  });
  if (ok) {
    await api.del(`/jobs/${encodeURIComponent(job.id)}`);
  }

  return ok;
};

/**
 * A small button for one queue action on a job.
 *
 * @param
 * {{ label: string, onClick: () => Promise<void>, class?: string, title?: string, denied?: string | null, children: Markup }}
 * props - Accessible label, the action, classes, tooltip, why the signed-in
 * person may not take it, and content
 * @returns {Markup} The button
 */
const JobButton = ({
  label,
  onClick,
  class: className = 'small',
  title,
  denied,
  children,
}) =>
  html`<${ActionButton}
    class=${className}
    label=${label}
    title=${title}
    onClick=${onClick}
    denied=${denied}
    >${children}<//
  >`;

/**
 * @typedef {object} JobActionsProps
 * @property {any} job - The job
 * @property {() => void} reload - What to do after a change
 * @property {(job: any) => void} [onRerun] - What to do with the new job of a
 * rerun, instead of a reload
 * @property {() => void} [onDeleted] - What to do once the job is deleted,
 * instead of a reload
 * @property {string} [project] - The name of the job's project, which the
 * signed-in person's permissions may leave out
 */

/**
 * Older local jobs have a commit but no explicit skip reason.
 *
 * @param {any} job - Job in the queue or on its own page
 * @returns {boolean} Whether to offer a one-time push
 */
const canPush = job =>
  isAdmin() &&
  job.state === 'succeeded' &&
  job.mode === 'rw' &&
  job.branch &&
  job.metadata?.pushed === false &&
  job.metadata.commit &&
  job.metadata.commits > 0 &&
  !('sourceWrite' in job.metadata) &&
  !job.metadata.sourceWriteError;

/**
 * Pushes the saved commit and refreshes the job after either outcome.
 *
 * @param {JobActionsProps} props - The job and refresh callback
 * @returns {Markup} The push action when available
 */
const PushBranch = ({ job, reload }) => {
  if (!canPush(job)) {
    return null;
  }
  /** Publishes one branch without changing the project's setting. */
  const push = async () => {
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/push`, {});
      toast('Branch pushed.', 'ok');
    } finally {
      reload();
    }
  };
  return html`<${JobButton} label="Push branch" onClick=${push}
    >Push branch<//
  >`;
};

/**
 * Queue controls for one job; which ones show depends on its state. Those
 * the signed-in person may not take say why; deleting, an owner's, shows to
 * owners only.
 *
 * @param {JobActionsProps} props - The job, what to do after a change, and
 * its project's name
 * @returns {Markup} The button row
 */
export const JobActions = ({ job, reload, onRerun, onDeleted, project }) => {
  const id = encodeURIComponent(job.id);
  const denied = deniedReason('queue', { id: job.projectId, name: project });
  /**
   * Wraps a request so it confirms with a toast and reloads.
   *
   * @param {() => Promise<unknown>} send - The request
   * @param {string} done - The toast text
   * @returns {() => Promise<void>} The click handler
   */
  const act = (send, done) => async () => {
    await send();
    toast(done, 'ok');
    reload();
  };
  /** Cancels the job, unless the user backs out. */
  const cancel = async () => {
    const cancelled = await cancelJob(job);
    if (cancelled) {
      toast('Job cancelled.', 'ok');
      reload();
    }
  };
  /** Queues the job's work again as a new job. */
  const rerun = async () => {
    const next = await api.post(`/jobs/${id}/rerun`, {});
    toast(`Queued again as ${next.id}.`, 'ok');
    if (onRerun) {
      onRerun(next);
    } else {
      reload();
    }
  };
  /** Deletes the job, unless the user backs out. */
  const remove = async () => {
    const deleted = await deleteJob(job);
    if (deleted) {
      toast('Job deleted.', 'ok');
      (onDeleted ?? reload)();
    }
  };
  const queued = job.state === 'queued';
  const finished = FINISHED.has(job.state);

  return html`<${RowActions}>
    <${PushBranch} job=${job} reload=${reload} />
    ${
      queued
        ? MOVES.map(
            ([to, label]) =>
              html`<${JobButton}
                class="small icon ghost"
                label=${`${label}: ${job.title}`}
                title=${`${label}. ${MOVE_NOTE}`}
                denied=${denied}
                onClick=${act(() => api.post(`/jobs/${id}/move`, { to }), `Moved ${to}.`)}
                ><${Icon} name=${to}
              /><//>`
          )
        : null
    }
    ${queued ? html`<${JobModelButton} key=${job.id} job=${job} reload=${reload} denied=${denied} />` : null}
    ${WAITING.has(job.state) ? html`<${PriorityButton} job=${job} reload=${reload} denied=${denied} />` : null}
    ${queued ? html`<${JobButton} denied=${denied} label=${`Park ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/park`, {}), 'Job parked.')}><${Icon} name="pause" />Park<//>` : null}
    ${job.state === 'parked' ? html`<${JobButton} denied=${denied} label=${`Resume ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/resume`, {}), 'Job resumed.')}><${Icon} name="play" />Resume<//>` : null}
    ${RETRYABLE.has(job.state) ? html`<${JobButton} denied=${denied} label=${`Retry ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/retry`, {}), 'Job queued again.')}><${Icon} name="refresh" />Retry<//>` : null}
    ${finished ? html`<${JobButton} denied=${denied} label=${`Rerun ${job.title} as a new job`} onClick=${rerun}><${Icon} name="refresh" />Rerun<//>` : null}
    ${CANCELLABLE.has(job.state) ? html`<${JobButton} class="small danger" denied=${denied} label=${`Cancel ${job.title}`} onClick=${cancel}><${Icon} name="stop" />Cancel<//>` : null}
    ${finished && isAdmin() ? html`<${JobButton} class="small danger" label=${`Delete ${job.title}`} onClick=${remove}><${Icon} name="trash" />Delete<//>` : null}
  <//>`;
};
