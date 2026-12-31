import { MINUTE_MS } from '#core/constants.mjs';
import { assertNoUnauthorizedAsk } from '#mcp/tools/request-checks.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { Actor, Job, Services } from '#services/types.d.ts' */
/** @import { enqueueSchema } from '#services/queue/enqueue.mjs' */
/** @import { z } from 'zod' */

/**
 * Queues a job, unless a remote runner's request is open, or changed
 * lately: then the job is parked behind a system approval instead. A runner
 * session is untrusted, and the model queueing may be acting on its words.
 * Every job queued over MCP comes through here, whoever queues it: the
 * orchestrator, or a person's own client, which is a model reading the same
 * requests whatever its token's role.
 *
 * @param {Services} services - The service layer
 * @param {z.input<typeof enqueueSchema>} input - The job
 * @param {Actor} actor - Who queued it
 * @returns {Promise<{ job: Job, approvalRef: string | null }>} The job, and
 * the approval it waits for when held
 */
export const enqueueWatched = async (services, input, actor) => {
  const settings = await services.settings.get('runners');
  const { tainted, requestIds } = await services.runners.exposure(
    settings.approval.windowMin * MINUTE_MS,
    true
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

/**
 * Queues a job for a REST caller. The orchestrator's job waits as
 * `enqueueWatched` says and, as over MCP, is refused while someone who may
 * not request it there waits for an answer; people's own, on the dashboard
 * or the CLI, are never held.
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

  // The queue checks the raw body later, and refuses one with no project.
  if (typeof input.project === 'string') {
    await assertNoUnauthorizedAsk({ services }, input.project);
  }

  return enqueueWatched(services, input, actor);
};
