import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';
import { Icon } from './icons.mjs';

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
 * Queue controls for one job; which ones show depends on its state.
 *
 * @param {{ job: any, reload: () => void }} props - The job, and what to do
 * after a change
 * @returns {Markup} The button row
 */
export const JobActions = ({ job, reload }) => {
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
  const queued = job.state === 'queued';

  return html`<div class="row-actions">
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
    ${CANCELLABLE.has(job.state) ? html`<${JobButton} class="small danger" label=${`Cancel ${job.title}`} onClick=${cancel}>Cancel<//>` : null}
  </div>`;
};
