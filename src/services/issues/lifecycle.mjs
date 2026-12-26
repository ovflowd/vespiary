import { MINUTE_MS } from '#core/constants.mjs';
import { randomToken } from '#core/ids.mjs';

import { createKvService, setValue } from '../kv.mjs';
import { createLeasesService } from '../leases.mjs';
import { closingRefs } from './references.mjs';
import { appliesTo, policyOf } from './writes.mjs';

/** @import {Job, ServiceDeps} from '../types.d.ts' */
/** @import {IssueDeps} from './types.d.ts' */
/** @typedef {Pick<Job, 'id'|'projectId'|'links'|'metadata'>} OutcomeJob */
/** @typedef {{job:OutcomeJob,when:'finish'|'landing',commit:string,refs:string[],needsVerification?:boolean}} Pending */

const namespace = 'issue.outcomes';

/**
 * Record work inside the transaction that confirms the job outcome.
 * @param {ServiceDeps} deps - Transaction services
 * @param {OutcomeJob} job - Associations at the time of the outcome
 * @param {'finish'|'landing'} when - Confirmed operation
 * @param {{commit:unknown,text?:string}} outcome - Commit and Git text to scan for suggestions
 */
export const stageOutcome = async (deps, job, when, { commit, text = '' }) => {
  if (typeof commit !== 'string' || !/^[a-f0-9]{7,64}$/i.test(commit)) {
    return;
  }
  const refs = closingRefs(text);
  const number = /** @type {{number?:unknown}|undefined} */ (
    job.metadata.pullRequest
  )?.number;
  const pullRequest =
    typeof number === 'number' && Number.isSafeInteger(number) && number > 0
      ? { number }
      : undefined;
  if (
    !job.links?.issues.length &&
    !(when === 'finish' && (refs.length || pullRequest))
  ) {
    return;
  }
  /** @type {Pending} */
  const value = {
    job: {
      id: job.id,
      projectId: job.projectId,
      links: job.links,
      metadata: { pullRequest },
    },
    when,
    commit,
    refs,
  };
  const key = JSON.stringify([job.id, when, commit]);
  await setValue(deps, { namespace, key, value });
};

/**
 * Drain committed outcomes even when the process stopped before dispatch.
 * @param {IssueDeps} deps - Issue services
 * @param {(job:OutcomeJob,when:'finish'|'landing',commit:string)=>Promise<void>} completed - Deliver authorized issue operations
 * @param {(job:OutcomeJob,text:string)=>Promise<unknown>} discover - Save review suggestions
 */
export const drainOutcomes = async (deps, completed, discover) => {
  const leases = createLeasesService(deps);
  const kv = createKvService(deps);
  const pending = await kv.keys(namespace);
  for (const key of pending) {
    const lease = `${namespace}:${key}`;
    try {
      /** @type {Pending|undefined} */
      const saved = await kv.get(namespace, key);
      if (!saved || saved.needsVerification) {
        continue;
      }
      // A failed try keeps its lease, which is the pause before the next one.
      const claim = await leases.acquire(
        lease,
        randomToken(12),
        10 * MINUTE_MS
      );
      if (!claim.acquired) {
        continue;
      }
      /** @type {Pending|undefined} */
      const outcome = await kv.get(namespace, key);
      if (outcome && !outcome.needsVerification) {
        const { job, when, commit, refs } = outcome;
        await completed(job, when, commit);
        if (when === 'finish') {
          await discoverOutcome(deps, job, refs, discover);
        }
        // A legacy snapshot may need manual resolution. Never infer its
        // destination from the current job or account.
        const unverified = await hasUnverified(deps, job, when);
        if (unverified) {
          await setValue(deps, {
            namespace,
            key,
            value: { ...outcome, needsVerification: true },
          });
          deps.log.warn(
            { jobId: job.id, when },
            'Pending issue outcome needs endpoint verification'
          );
        } else {
          await kv.delete(namespace, key);
        }
      }
      await leases.forget(lease);
    } catch {
      deps.log.warn('Will retry pending issue outcome');
    }
  }
};

/**
 * Check whether only a missing endpoint prevented an enabled delivery.
 * @param {IssueDeps} deps - Issue services
 * @param {OutcomeJob} job - Associations at the time of the outcome
 * @param {'finish'|'landing'} when - Confirmed operation
 * @returns {Promise<boolean>} True when verifying the endpoint would let an
 * update be sent.
 */
async function hasUnverified({ projects, provider }, job, when) {
  const items = (job.links?.issues ?? []).filter(
    item =>
      item.authorized === true &&
      item.kind === 'issue' &&
      item.endpoint === undefined
  );
  if (!items.length) {
    return false;
  }
  const project = await projects.find(job.projectId);
  if (!project) {
    return false;
  }
  const policy = policyOf(project);
  const comment =
    when === 'finish' ? policy.commentOnFinish : policy.commentOnLanding;
  const enabled =
    (comment && policy.comments === 'send') ||
    (when === 'landing' && policy.closeOnLanding);
  if (!policy.writes || !enabled) {
    return false;
  }
  const adapter = await provider(project);
  return items.some(
    item =>
      adapter &&
      appliesTo(adapter.repo, { ...item, endpoint: adapter.repo.endpoint })
  );
}

/**
 * Keep discovery failures independent of confirmed issue deliveries.
 * @param {IssueDeps} deps - Issue services
 * @param {OutcomeJob} job - Completed job
 * @param {string[]} refs - Candidate references
 * @param {(job:OutcomeJob,text:string)=>Promise<unknown>} discover - Save review suggestions
 */
async function discoverOutcome(deps, job, refs, discover) {
  try {
    await discover(job, refs.map(ref => `fixes ${ref}`).join('\n'));
  } catch {
    deps.log.warn({ jobId: job.id }, 'Could not discover issue references');
  }
}
