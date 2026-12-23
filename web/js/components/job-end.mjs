import { api } from '../lib/api.mjs';
import { confirmAction } from './dialog.mjs';

/**
 * Cancels a job after a confirmation that says whether a running agent is
 * stopped.
 *
 * @param {any} job - The job
 * @returns {Promise<boolean>} False when the user backed out
 */
export const cancelJob = async job => {
  const cascade = job.children?.some(
    (/** @type {any} */ child) => child.state === 'queued'
  );
  const effect = `${
    cascade ? 'Also cancel queued sub-jobs. ' : ''
  }Vespiary stops any running work and keeps the job’s branch if it exists.`;
  const ok = await confirmAction({
    title: `Cancel “${job.title}”?`,
    body:
      job.state === 'queued'
        ? `This removes the job from the queue. ${effect}`
        : effect,
    dismissLabel: job.state === 'running' ? 'Keep running' : 'Keep job',
    confirmLabel: 'Cancel job',
    danger: true,
  });
  if (ok) {
    await api.post(
      `/jobs/${encodeURIComponent(job.id)}/cancel`,
      cascade ? { cascade: true } : {}
    );
  }

  return ok;
};

/**
 * Deletes a finished job from the history after a confirmation.
 *
 * @param {any} job - The job
 * @returns {Promise<boolean>} False when the user backed out
 */
export const deleteJob = async job => {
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
