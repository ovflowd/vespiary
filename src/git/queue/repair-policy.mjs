import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';

import {
  covers,
  distinct,
  execution,
  identity,
  releases,
} from './model-identity.mjs';
import { digest } from './policy.mjs';

/** @import {Entry,Repair} from './types.d.ts' */
/** @import {Settings} from '#config/types.d.ts' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @typedef {Settings['mergeQueue']} Policy */

/** Bind queued disclosures and repair verification to the effective policy.
 * @param {Policy} policy - Queue configuration
 * @param {Settings} settings - Instance defaults
 * @returns {string}
 * A stable digest of settings that can change the repair decision.
 */
export function fingerprint(policy, settings) {
  const {
    conflicts,
    repairModels,
    localRepairModel,
    maxRepairAttempts,
    requireLightweightReview,
    regenerate,
    mergeMethod,
    enabled,
    checks,
  } = policy;
  return digest(
    JSON.stringify([
      enabled,
      conflicts,
      repairModels,
      maxRepairAttempts,
      requireLightweightReview,
      regenerate,
      mergeMethod,
      checks,
      settings.swarm.mergeQueue,
      // Only when set, so that repairs under way survive an update.
      ...(localRepairModel ? [localRepairModel] : []),
    ])
  );
}

/** @param {ModuleContext} ctx - Leader
 * @param {Policy} policy - Effective settings
 * @param {Job} source - Original worker
 * @returns {Promise<{ models: string[]; policy: string; }>}
 * Repair models in preference order, plus the policy fingerprint.
 */
export async function targets(ctx, policy, source) {
  const settings = await ctx.services.settings.getAll();
  const { providers, swarm } = settings;
  const configured = policy.repairModels.length
    ? policy.repairModels
    : swarm.mergeQueue?.repair.models;
  const order = [...(configured ?? [])];
  if (!order.length) {
    const accounts = await ctx.services.accounts.list();
    const preferred = [];
    for (const id of /** @type {const} */ (['codex', 'claude'])) {
      if (
        !providers[id].enabled ||
        !accounts.some(
          a =>
            a.provider === id &&
            a.enabled &&
            a.weight > 0 &&
            !a.lastError &&
            (a.cooldownUntil ?? 0) <= ctx.clock.now()
        )
      ) {
        continue;
      }
      const cheap = providers[id].preferredModels.find(name =>
        /mini|nano|haiku/i.test(name)
      );
      order.push(
        `${id}:${
          cheap ?? (id === 'codex' ? 'gpt-5.4-mini' : 'claude-haiku-4-5')
        }`
      );
      // A name the owner listed still runs if the account refuses the one above.
      const [first] = providers[id].preferredModels;
      if (first) {
        preferred.push(`${id}:${first}`);
      }
    }
    order.push(...preferred);
    order.push(source.provider + (source.model ? `:${source.model}` : ''));
  }
  const local = policy.localRepairModel ? [policy.localRepairModel] : [];
  return {
    models: [...new Set([...local, ...order])],
    policy: fingerprint(policy, settings),
  };
}

/** Ask the scheduler which models a node can run a repair job on.
 * @param {ModuleContext['services']} services - Queue
 * @param {Project} project - Project of the job
 * @param {string[]} models - Provider and optional model, preferred first
 * @returns {Promise<{now:string[],any:string[]}>} Those a node runs now, and
 * those one runs at all */
export async function placeable({ queue }, project, models) {
  const fit = await queue.runnerFit({
    project,
    labels: project.labels,
    affinity: null,
    offered: false,
  });
  const now = [];
  const any = [];
  for (const model of models) {
    const [provider] = model.split(':', 1);
    const found = await fit(provider);
    if (found === 'now') {
      now.push(model);
    }
    if (found) {
      any.push(model);
    }
  }
  return { now, any };
}

/**
 * @param {Job} job - Queue worker
 * @returns {boolean}
 * True for a queue worker restricted to replacing conflict hunks.
 */
export const hunkJob = job =>
  job.createdBy === 'merge-queue' && job.metadata?.hunkOnly === true;

/**
 * @param {Job} job - Queue worker
 * @returns {boolean} Whether the worker matches the requested provider and model */
function matchesTarget(job) {
  return matches(job.metadata.target, effectiveTarget(job));
}

/** @param {Job} job - Worker after node selection
 * @returns {string} Model requested on the executing node */
function effectiveTarget(job) {
  return job.provider + (job.model ? `:${job.model}` : '');
}

/** @param {string} requested - Configured target
 * @param {string} actual - Effective worker
 * @returns {boolean} Whether a provider default or an exact model matches */
function matches(requested, actual) {
  return requested === actual || requested === actual.split(':')[0];
}

/** @param {Job} job - Queued worker
 * @param {Project} project - Latest project
 * @param {Settings} settings - Current defaults */
export function checkWorker(job, project, settings) {
  const policy = resolveQueue(settings.mergeQueue, project.providerOverrides);
  if (
    !policy.enabled ||
    !policy.conflicts ||
    job.metadata.repairPolicy !== fingerprint(policy, settings) ||
    !matchesTarget(job)
  ) {
    throw conflict('Repair policy or model changed');
  }
}

/** Attempts whose answers are not in the result. */
const UNUSED = new Set(['invalid', 'unavailable', 'rejected', 'discarded']);
/** Attempts that do not count against `maxRepairAttempts`. */
const FREE = new Set(['unavailable', 'accepted', 'discarded', 'recalled']);

/** Models that could not run are skipped. After the list ends its last model
 * gets the remaining tries, and it also gets the last try of a longer list, so
 * list the strongest model last.
 * @param {Repair} repair - Current replay
 * @param {number} max - Attempts allowed
 * @returns {string|undefined} Who repairs next, if anyone */
export function nextTarget({ models, attempts, spent: carried = 0 }, max) {
  const spent = carried + attempts.filter(a => !FREE.has(a.status)).length;
  if (spent >= max) {
    return;
  }
  const down = new Set(
    attempts.filter(a => a.status === 'unavailable').map(a => a.target)
  );
  const open = models.filter(model => !down.has(model));
  return spent && spent === max - 1
    ? open.at(-1)
    : open[Math.min(spent, open.length - 1)];
}

/** A later conflict shows that Git took the last answers, so the next commit
 * of the range does not cost another attempt.
 * @param {Repair} r - State before this replay
 * @param {string[]|undefined} answers - Answers this replay used */
export function advance(r, answers) {
  const last = r.attempts.at(-1);
  if (
    last?.status === 'proposed' &&
    (answers?.length ?? 0) > (r.prefix?.length ?? 0)
  ) {
    last.status = 'accepted';
    delete r.feedback;
  }
}

/** A refused result must not keep the answers for earlier commits.
 * @param {Repair} r - Repair whose complete result was refused */
export function restart(r) {
  const last = r.attempts.at(-1);
  if (last?.status === 'proposed') {
    last.status = 'rejected';
  }
  if (!r.first || !r.prefix?.length) {
    return;
  }
  r.pending = r.first;
  delete r.prefix;
  for (const attempt of r.attempts) {
    if (attempt.status === 'accepted') {
      attempt.status = 'discarded';
    }
  }
}

/** @param {Repair} [r] - Repair that a rebuild drops
 * @returns {number|undefined} Failed attempts that still count afterwards */
export const failedAttempts = r =>
  r &&
  (r.spent ?? 0) +
    r.attempts.filter(a => a.status === 'invalid' || a.status === 'rejected')
      .length;

/** An unverified writer would leave nobody to review its answer.
 * @param {{target:string,effective?:string,reported?:string,models?:string[]}} attempt - Answer
 * @returns {boolean} Whether usage confirms who wrote it */
export const confirmed = ({ target, effective, reported, models }) =>
  Boolean(
    identity(target) &&
    effective &&
    matches(target, effective) &&
    execution(effective, reported) &&
    releases(effective, models).every(Boolean)
  );

/** @param {Repair} repair - Current replay
 * @returns {string[]} Models that usage can confirm and another one can review */
export function writers({ models, attempts, unfit }) {
  const down = new Set([
    ...(unfit ?? []),
    ...attempts.filter(a => a.status === 'unavailable').map(a => a.target),
  ]);
  return models.filter(target => {
    const writer = identity(target);
    return (
      writer &&
      models.some(model => {
        const reviewer = down.has(model) ? undefined : identity(model);
        return reviewer && distinct(reviewer, writer);
      })
    );
  });
}

/** Saved rebase answers can include earlier proposals. An invalid reply
 * supplies no answers, while an unavailable worker cannot take the review.
 * @param {Repair} repair - Current replay
 * @param {string} [effective] - Selected reviewer when checking approval
 * @param {string} [reported] - Reviewer's model from usage
 * @returns {string|undefined} First eligible target in the configured order */
export function reviewTarget(
  { models, attempts, prefix, reviewer, unfit },
  effective,
  reported
) {
  const authors =
    prefix?.length || attempts.some(a => a.status === 'recalled')
      ? attempts.filter(a => !UNUSED.has(a.status))
      : attempts.slice(-1);
  const actual = effective && execution(effective, reported);
  return models.find(target => {
    const choice = identity(target);
    if (
      !choice ||
      (effective &&
        (target !== reviewer || !matches(target, effective) || !actual))
    ) {
      return false;
    }
    return (
      !attempts.some(a => a.status === 'unavailable' && a.target === target) &&
      !unfit?.includes(target) &&
      authors.every(writer => {
        const requested = identity(writer.target);
        const selected = writer.effective;
        if (
          !requested ||
          !selected ||
          !matches(writer.target, selected) ||
          covers(choice, requested) ||
          covers(requested, choice)
        ) {
          return false;
        }
        const release = execution(selected, writer.reported);
        return [release, ...releases(selected, writer.models)].every(
          used => used && used !== actual && !covers(choice, used)
        );
      })
    );
  });
}

/** @param {Repair} repair - Current replay
 * @param {string} [candidate] - Commit to land
 * @returns {boolean} Whether the exact result has the required review evidence */
export function vetted(repair, candidate) {
  if (
    !repair.attempts?.length &&
    repair.report.equivalent === true &&
    !repair.report.files.length
  ) {
    return true;
  }
  return Boolean(
    candidate &&
    repair.approved === candidate &&
    repair.review &&
    repair.reviewer &&
    repair.reviewIdentity &&
    repair.reviewer ===
      reviewTarget(repair, repair.reviewIdentity, repair.reviewModel)
  );
}

/** Check the target again when accepting a result, including after an upgrade.
 * @param {Entry} e - Active entry
 * @param {Job} job - Completed worker
 * @returns {{repair:Repair,target:string}} The matching attempt or review */
export function repairWorker(e, job) {
  const r = e.repair;
  if (
    !r ||
    r.active !== job.id ||
    job.parentId !== e.id ||
    job.mode !== 'ro' ||
    job.metadata.repairPolicy !== r.policy ||
    !hunkJob(job)
  ) {
    throw conflict('Invalid repair worker');
  }
  const effective = effectiveTarget(job);
  const target =
    r.review === job.id ? checkedReviewer(r, job) : r.attempts.at(-1)?.target;
  if (!target || target !== job.metadata.target || !matchesTarget(job)) {
    throw conflict('Repair worker changed. Retry integration');
  }
  return { repair: r, target: effective };
}

/** @param {Repair} r - Current repair
 * @param {Job} job - Finished review
 * @returns {string|undefined} Pinned model if still eligible */
function checkedReviewer(r, job) {
  if (job.state === 'cancelled') {
    throw conflict(
      'Lightweight review cancelled or timed out. Check model availability and retry integration'
    );
  }
  return r.reviewer;
}

/** @param {Job} job - Completed worker
 * @returns {string|undefined} Single model confirmed by the executor */
export function reportedModel({ metadata }) {
  return typeof metadata.model === 'string' &&
    metadata.model === metadata.repairModel
    ? metadata.model
    : undefined;
}

/** @param {Repair} repair - Current replay
 * @param {Job} job - Completed review
 * @param {string} target - Selected worker
 * @param {string} commit - Reviewed candidate */
export function recordApproval(repair, job, target, commit) {
  const model = reportedModel(job);
  if (!reviewTarget(repair, target, model)) {
    throw conflict(
      'Unverified review model. Check model usage and retry integration'
    );
  }
  repair.reviewModel = model;
  repair.reviewIdentity = target;
  repair.approved = commit;
}
