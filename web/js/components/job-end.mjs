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
  const question =
    job.state === 'queued'
      ? 'Remove this job from the queue?'
      : 'Cancel this job and stop any running work?';
  const ok = await confirmAction({
    title: cascade ? 'Cancel this job and its queued sub-jobs?' : question,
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
    title: 'Delete this job, its logs and its result?',
    confirmLabel: 'Delete job',
    danger: true,
  });
  if (ok) {
    await api.del(`/jobs/${encodeURIComponent(job.id)}`);
  }

  return ok;
};
