/** @import { Project, Job } from '#services/types.d.ts' */

import assert from 'node:assert/strict';

import { digest } from '../policy.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { QueueEvidence } from './types.d.ts' */

/**
 * Create the Git project with the scenario's own review and landing settings.
 * @param {Services} services - Fixture services
 * @param {string} source - Repository URL
 * @param {Parameters<Services['projects']['create']>[0]['providerOverrides']} providerOverrides - Scenario settings
 * @returns {Promise<Project>}
 */
export const createQueueProject = (services, source, providerOverrides) =>
  services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides,
  });

/**
 * Lease the next job and supply the worker's evidence. Some scenarios
 * deliberately override the source to simulate a different checkout.
 * @param {Services['queue']} queue - Fixture queue
 * @param {string} source - Repository URL
 * @param {{markRunning?:boolean}} [options] - Record the checkout before completion
 * @returns {(resultSummary: string, metadata: QueueEvidence) => Promise<Job>}
 */
export const completeQueuedJob =
  (queue, source, { markRunning = false } = {}) =>
  /** @param {string} resultSummary - Worker reply
   * @param {QueueEvidence} metadata - Git evidence
   * @returns {Promise<Job>}
   */
  async (resultSummary, metadata) => {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);

    if (
      markRunning ||
      (job.mode === 'rw' && !job.branch && metadata.mergeBranch)
    ) {
      await queue.markRunning(job.id, job.leaseToken, {
        branch: metadata.mergeBranch,
      });
    }

    return queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  };
