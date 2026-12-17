import { MINUTE_MS } from '#core/constants.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { Actor, Job, Services } from '#services/types.d.ts' */
/** @import { enqueueSchema } from '#services/queue/manage.mjs' */
/** @import { z } from 'zod' */

/**
 * Queues a job for a caller. A job the orchestrator queues while a remote
 * runner's request is open, or soon after one changed, is parked behind a
 * system approval instead: a runner session is untrusted, and the
 * orchestrator may be acting on its words. Humans (admins) are never held.
 *
 * @param {Services} services - The service layer
 * @param {Auth} auth - The caller
 * @param {z.input<typeof enqueueSchema>} input - The job
 * @param {Actor} actor - Who queued it
 * @returns {Promise<{ job: Job, approvalRef: string | null }>} The job, and
 * the approval it waits for when held
 */
export const enqueueFor = async (services, auth, input, actor) => {
  if (auth.role !== 'orchestrator') {
    const job = await services.queue.enqueue(input, actor);

    return { job, approvalRef: null };
  }

  const settings = await services.settings.get('runners');
  const { tainted, requestIds } = await services.runners.exposure(
    settings.approval.windowMin * MINUTE_MS
  );

  if (!tainted) {
    const job = await services.queue.enqueue(input, actor);

    return { job, approvalRef: null };
  }

  return services.runners.holdJob(input, actor, {
    requestIds,
    timeoutSec: settings.approval.timeoutSec,
  });
};
