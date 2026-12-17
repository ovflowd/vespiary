import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';
import { Icon } from './icons.mjs';
import { RowActions } from './row-actions.mjs';

/** @import { Markup } from '../types.d.ts' */

const MOVES = /** @type {const} */ ([
  ['top', 'Move to top'],
  ['up', 'Move up'],
  ['down', 'Move down'],
  ['bottom', 'Move to bottom'],
]);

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
        ? 'The running agent is stopped (SIGTERM, then SIGKILL after 10 s).'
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
    body: 'The job is deleted with its logs and result. Its token usage stays in the usage totals.',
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
 * {{ label: string, onClick: () => Promise<void>, class?: string, children: Markup }}
 * props - Accessible label, the action, classes and content
 * @returns {Markup} The button
 */
const JobButton = ({ label, onClick, class: className = 'small', children }) =>
  html`<${ActionButton} class=${className} label=${label} onClick=${onClick}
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
 */

/**
 * Queue controls for one job; which ones show depends on its state.
 *
 * @param {JobActionsProps} props - The job, and what to do after a change
 * @returns {Markup} The button row
 */
export const JobActions = ({ job, reload, onRerun, onDeleted }) => {
  const id = encodeURIComponent(job.id);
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
    ${
      queued
        ? MOVES.map(
            ([to, label]) =>
              html`<${JobButton}
                class="small icon ghost"
                label=${`${label}: ${job.title}`}
                onClick=${act(() => api.post(`/jobs/${id}/move`, { to }), `Moved ${to}.`)}
                ><${Icon} name=${to}
              /><//>`
          )
        : null
    }
    ${queued ? html`<${JobButton} label=${`Park ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/park`, {}), 'Job parked.')}>Park<//>` : null}
    ${job.state === 'parked' ? html`<${JobButton} label=${`Resume ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/resume`, {}), 'Job resumed.')}>Resume<//>` : null}
    ${RETRYABLE.has(job.state) ? html`<${JobButton} label=${`Retry ${job.title}`} onClick=${act(() => api.post(`/jobs/${id}/retry`, {}), 'Job queued again.')}>Retry<//>` : null}
    ${finished ? html`<${JobButton} label=${`Rerun ${job.title} as a new job`} onClick=${rerun}>Rerun<//>` : null}
    ${CANCELLABLE.has(job.state) ? html`<${JobButton} class="small danger" label=${`Cancel ${job.title}`} onClick=${cancel}>Cancel<//>` : null}
    ${finished ? html`<${JobButton} class="small danger" label=${`Delete ${job.title}`} onClick=${remove}>Delete<//>` : null}
  <//>`;
};
