import { createRef } from 'preact';

import { api } from '../lib/api.mjs';
import { ACTIVE_STATES } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { deniedReason, isAdmin } from '../lib/rights.mjs';
import { toast } from '../lib/toast.mjs';
import { confirmAction } from './dialog.mjs';
import { PriorityDialog } from './job-priority.mjs';
import { JobModelButton } from './model-picker.mjs';
import { RowAction, RowActions } from './row-actions.mjs';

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

/** @type {Record<string, string>} */
const CANCEL_LABELS = { running: 'Cancel job', queued: 'Remove from queue' };

/** States from which a job can be retried. */
const RETRYABLE = new Set(['failed', 'parked', 'cancelled']);

/** States in which a job can be cancelled. */
const CANCELLABLE = new Set([...WAITING, ...ACTIVE_STATES]);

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
  const effect =
    'Vespiary stops any running work and keeps the job’s branch if it exists.';
  const ok = await confirmAction({
    title: `Cancel “${job.title}”?`,
    body:
      job.state === 'queued'
        ? `This removes the job from the queue. ${effect}`
        : effect,
    dismissLabel: 'Keep running',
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
 * @typedef {object} JobActionsProps
 * @property {boolean} [labelled] - Show button text and keep actions visible on phones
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
const PushBranch = ({ job, reload, labelled }) => {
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
  return html`<${RowAction}
    labelled=${labelled}
    label="Push branch"
    title="Push branch"
    icon="send"
    onClick=${push}
  />`;
};

/**
 * Refreshes the list after a successful queue change.
 *
 * @param {() => Promise<unknown>} send - The request
 * @param {string} done - The toast text
 * @param {() => void} reload - Refresh after the action
 * @returns {() => Promise<void>} The click handler
 */
const act = (send, done, reload) => async () => {
  await send();
  toast(done, 'ok');
  reload();
};

/**
 * Controls that disappear as soon as the job leaves the queue.
 * @param {JobActionsProps & {denied: string | null, showModel: () => void}} props - Job and editor trigger
 * @returns {Markup} Move, model and park buttons
 */
const QueuedActions = ({ job, reload, labelled, denied, showModel }) => {
  const id = encodeURIComponent(job.id);
  return html`<div class="job-moves" role="group" aria-label="Reorder">
      ${labelled ? html`<span aria-hidden="true">Move</span>` : null}
      ${MOVES.map(
        ([to, label]) =>
          html`<${RowAction}
            icon=${to}
            label=${`${label}: ${job.title}`}
            title=${`${label}. ${MOVE_NOTE}`}
            denied=${denied}
            onClick=${act(() => api.post(`/jobs/${id}/move`, { to }), `Moved ${to}.`, reload)}
          />`
      )}
    </div>
    <${RowAction}
      labelled=${labelled}
      denied=${denied}
      opensDialog
      icon="chip"
      title="Model"
      label=${`Model of ${job.title}`}
      onClick=${showModel}
    />
    <${RowAction}
      labelled=${labelled}
      denied=${denied}
      label=${`Park ${job.title}`}
      onClick=${act(() => api.post(`/jobs/${id}/park`, {}), 'Job parked.', reload)}
      icon="pause"
      title="Park"
    />`;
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
export const JobActions = ({
  job,
  reload,
  onRerun,
  onDeleted,
  project,
  labelled,
}) => {
  const id = encodeURIComponent(job.id);
  const denied = deniedReason('queue', { id: job.projectId, name: project });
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
  // The menu can disappear while a native dialog is still modal.
  /** @type {import('preact').RefObject<(() => void) | null>} */
  const model = createRef();
  /** @type {import('preact').RefObject<(() => void) | null>} */
  const priority = createRef();
  const queued = job.state === 'queued';
  const finished = FINISHED.has(job.state);

  const overflow =
    !labelled && !ACTIVE_STATES.includes(job.state)
      ? `Actions for ${job.title}`
      : undefined;
  const cancelText = CANCEL_LABELS[job.state] ?? 'Cancel';
  const [cancelLabel, cancelTitle] = labelled
    ? [cancelText, cancelText]
    : [`Cancel job ${job.title}`, 'Cancel job'];
  const action = { labelled, denied };

  return html`<${RowActions} overflow=${overflow} key=${id}>
      ${job.state === 'parked' ? html`<${RowAction} ...${action} primary label=${`Resume ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/resume`, {}), 'Job resumed.', reload)} icon="play" title="Resume" />` : null}
      ${RETRYABLE.has(job.state) ? html`<${RowAction} ...${action} primary label=${`Retry ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/retry`, {}), 'Job queued again.', reload)} icon="refresh" title="Retry" />` : null}
      ${finished ? html`<${RowAction} ...${action} primary=${job.state === 'succeeded'} label=${`Rerun ${job.title} as a new job`} onClick=${rerun} icon="rerun" title="Rerun" />` : null}
      <${PushBranch} job=${job} reload=${reload} labelled=${labelled} />
      ${WAITING.has(job.state) ? html`<${RowAction} ...${action} opensDialog icon="flag" title="Priority" label=${`Priority of ${job.title}`} onClick=${() => priority.current?.()} />` : null}
      ${queued ? html`<${QueuedActions} ...${action} job=${job} reload=${reload} showModel=${() => model.current?.()} />` : null}
      ${finished && isAdmin() ? html`<${RowAction} labelled=${labelled} danger opensDialog label=${`Delete ${job.title}`} onClick=${remove} icon="trash" title="Delete" />` : null}
      ${CANCELLABLE.has(job.state) ? html`<${RowAction} ...${action} danger opensDialog label=${cancelLabel} onClick=${cancel} icon="cancel" title=${cancelTitle} />` : null}
    <//>
    ${queued ? html`<${JobModelButton} key=${`model-${job.id}`} job=${job} reload=${reload} showRef=${model} />` : null}
    ${WAITING.has(job.state) ? html`<${PriorityDialog} key=${`priority-${job.id}`} job=${job} reload=${reload} showRef=${priority} />` : null}`;
};
