import { CLAIM_PREFIX } from './constants.mjs';

/**
 * A dry run may read leases but must never acquire or renew them.
 * @param {import('./runtime.mjs').OrchestratorRuntime} runtime - Session
 * @param {import('./types.d.ts').PendingWork} pending - All work
 */
export const previewClaims = async (runtime, pending) => {
  const requests = [];
  const jobs = [];
  for (const request of pending.requests) {
    const lease = await runtime.services.leases.get(
      `${CLAIM_PREFIX}request:${request.id}`
    );
    if (lease?.holder === runtime.id) {
      requests.push(request);
    }
  }
  for (const job of pending.jobs) {
    const lease = await runtime.services.leases.get(
      `${CLAIM_PREFIX}job:${job.id}`
    );
    if (lease?.holder === runtime.id) {
      jobs.push(job);
    }
  }
  return { ...pending, requests, jobs };
};
