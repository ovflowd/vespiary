import { conflict, isVespiaryError } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';

import { opensBatch } from './batch.mjs';
import { checkReplayModes, noteOverlap } from './candidate-history.mjs';
import { recordCandidate, refusedLending } from './candidate-jobs.mjs';
import {
  placeAgain,
  placeEntry,
  prepareCandidate,
} from './candidate-placement.mjs';
import { assertSigned } from './candidate-signature.mjs';
import { carriedApprovals, checkedAgain } from './carried-approvals.mjs';
import { expire, startChecks } from './check-jobs.mjs';
import { planChecks } from './check-plan.mjs';
import { MERGE_QUEUE_ACTOR } from './constants.mjs';
import { equivalent, cleanIntegration, contains } from './equivalence.mjs';
import { validateIntegration } from './evidence.mjs';
import { verifyRange } from './fast-forward.mjs';
import { heldRepairs } from './hygiene.mjs';
import { assertHooksRun, pinCheckout } from './integration-guards.mjs';
import {
  access,
  readBase,
  fetchHistory,
  reviewedTip,
  signer,
} from './land.mjs';
import { trainKey } from './lease.mjs';
import { policyFor } from './policy.mjs';
import {
  noteCandidateChange,
  noteReviewedChange,
} from './protected-change.mjs';
import { checkStart } from './range-approval.mjs';
import { resolved } from './recall.mjs';
import { inspectReplay, response } from './repair.mjs';
import { requeue } from './retry.mjs';
import {
  assertCandidate,
  assertRange,
  includesCommit,
  landingMethod,
} from './reviewed-range.mjs';
import { agentOf, sourceMessage, subjectsFor } from './subjects.mjs';
import { unconfirmed } from './summary.mjs';
import { assertJudged } from './unjudged.mjs';

/** @import { Entry, RepairRequest, Place } from './types.d.ts' */
/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Project, Job } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { QueueWork } from './land.mjs' */
/** @import { Policy } from './retry.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Work pinned to a predecessor or the remote
 * @param {Job} source - Reviewed job
 * @returns {Promise<void>}
 */
export async function integrate(ctx, p, work, source) {
  const { entry: e, lane, cleanup } = work;
  const policy = await policyFor(ctx, p);
  const { options, grant } = await access(ctx, p, cleanup, e);
  if (!e.stackedOn) {
    e.base = await readBase(p.source, lane.base, options);
    e.under = e.base;
  }
  const base = e.base;
  if (!base) {
    throw conflict('Missing base');
  }
  if (base === e.head && !e.stackedOn) {
    return equivalent(e, base, lane.base);
  }
  await git(['init', '--bare', '--quiet'], options);
  await git(['fetch', '--no-tags', '--', p.source, base, e.head], options);
  e.startCheck = await checkStart(ctx, options, { p, entry: e });
  const checked = checkedAgain.bind(null, ctx, p, lane.base, policy);
  e.approvals = await carriedApprovals(options, base, e, checked);
  e.repairs = await heldRepairs(ctx, options, lane, { entry: e, source });
  await noteReviewedChange(options, { lane, entry: e, source, p, policy });
  // A fast-forward lands every commit above the target, so the reviewed diff
  // must start at or below it.
  const messages = await subjectsFor(ctx, options, source, e);
  e.subjects = messages.subjects;
  let direct = await coversRange(options, e, base);
  if (direct && policy.requireSignature) {
    const publicKey = await signer(ctx, grant);
    const range = `${base}..${e.head}`;
    direct = await passes(() => verifyRange(options, range, publicKey));
  }
  if (direct) {
    direct = await landsAsReviewed(options, e, base);
  }
  if (direct) {
    return landDirect(ctx, p, work, { options, source, policy });
  }
  const method = landingMethod(e, policy.mergeMethod);
  await assertRange(options, e, base, method);
  const range = { base, head: e.head, fork: String(e.reviewedBase), method };
  // The queue works out here what a clean candidate holds, so that only this
  // commit gets the project's signature on another node.
  const place = await prepareCandidate(ctx, options, {
    source,
    policy,
    work: {
      ...range,
      replays: Boolean(policy.conflicts),
      leader: Boolean(e.leader),
      ...messages,
    },
    target: lane.base,
  });
  const overlap = await noteOverlap(options, e, base);
  if (overlap && policy.conflicts && !place.plan) {
    await checkReplayModes(options, range);
  }
  await enqueueIntegration(ctx, work, policy, { source, place, messages });
}

/** The reviewed commit is the candidate, so nothing builds it.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Entry that covers the target
 * @param {{options:GitOptions,source:Job,policy:Policy}} at - Private repo, reviewed job and requirements */
async function landDirect(ctx, p, work, { options, source, policy }) {
  const { entry: e } = work;
  const { branch, tip } = await reviewedTip(p.source, source, options);
  if (tip !== e.head) {
    throw conflict('Reviewed branch moved');
  }
  Object.assign(e, { direct: true, branch, candidate: e.head });
  await noteCandidateChange(options, { entry: e, project: p, policy });
  await planChecks(ctx, options, { p, lane: work.lane, entry: e, policy });
  await enqueueChecks(ctx, p, work, policy);
}

/** @param {GitOptions} options - Private repo
 * @param {Entry} e - Reviewed work
 * @param {string} base - Target tip
 * @returns {Promise<boolean>} Whether landing would accept the reviewed commits */
const landsAsReviewed = (options, { head, reviewedBase }, base) => {
  const target = { expected: base, head, reviewed: head, reviewedBase };
  return passes(() =>
    assertCandidate(options, { ...target, method: 'direct' })
  );
};

/** Landing would refuse these commits, while a fresh integration can still
 * sign them, ask for another review or explain the problem.
 * @param {()=>Promise<void>} assertion - Check that landing repeats
 * @returns {Promise<boolean>} Whether it passes */
async function passes(assertion) {
  try {
    await assertion();
    return true;
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
      throw error;
    }
    return false;
  }
}

/** @param {GitOptions} options - Private repo
 * @param {Entry} e - Reviewed work
 * @param {string} base - Target tip
 * @returns {Promise<boolean>}
 * True only when the reviewed base is proven to be covered.
 */
async function coversRange(
  options,
  { head, reviewedBase, reworked, subjects },
  base
) {
  // The history of a fix can hold a rejected commit.
  if (!reviewedBase || reworked || Object.keys(subjects ?? {}).length) {
    return false;
  }
  const descends = await includesCommit(options, head, base);
  if (!descends) {
    return false;
  }
  return includesCommit(options, base, reviewedBase);
}

/** Each entry has at most one integration worker.
 * @param {ModuleContext} ctx - Leader
 * @param {string} key - Worker slot of the entry
 * @returns {Promise<boolean>} Whether its last worker is still at it */
const stillRuns = async (ctx, key) => {
  const { kv, jobs } = ctx.services;
  const running = await kv.get('merge.train', key);
  if (!running) {
    return false;
  }
  const previous = await jobs.get(running).catch(error => {
    if (!isVespiaryError(error) || error.code !== 'E_NOT_FOUND') {
      throw error;
    }
    return null;
  });

  return ['queued', 'leased', 'running'].includes(previous?.state ?? '');
};

/** @param {ModuleContext} ctx - Leader
 * @param {QueueWork} work - Active entry
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - History policy
 * @param {{source:Job,answers?:string[],place?:Place,messages?:Awaited<ReturnType<typeof subjectsFor>>}} input - Reviewed job, optional resolutions and where a clean candidate may be built */
async function enqueueIntegration(ctx, work, policy, input) {
  const { source, answers } = input;
  const { entry: e, lane } = work;
  const { kv } = ctx.services;
  const key = trainKey(source.metadata.mergeSource, lane.base, e.id);
  const busy = await stillRuns(ctx, key);
  if (busy) {
    return;
  }
  e.started ??= ctx.clock.now();
  const mergeMethod = landingMethod(e, policy.mergeMethod);
  // A candidate whose content nobody can know beforehand, such as one with a
  // repaired conflict, gets its signature only on this node.
  const { plan, nodeAffinity } = await placeEntry(ctx, policy, work, input);
  /** @type {Job|undefined} */
  let previous;
  if (!input.messages && e.integration) {
    previous = await ctx.services.jobs.get(e.integration);
  }
  const queued = { entry: e.id, target: lane.base, train: key };
  const integration = await kv.transaction(async () => {
    const job = await enqueueCandidate();
    await recordCandidate(ctx, job, { plan, answers }, queued);
    await kv.set('merge.train', key, job.id);
    return job;
  });
  e.integration = integration.id;
  e.state = 'rebasing';

  /**
   * No agent reads the prompt: the executor applies the range with Git.
   * @returns {Promise<Job>}
   * The queued job pinned to the source and target of the integration.
   */
  function enqueueCandidate() {
    return ctx.services.queue.enqueue(
      {
        project: source.projectId,
        parentId: e.id,
        maxAttempts: 1,
        title: `Integrate ${e.id}`,
        mode: 'rw',
        nodeAffinity,
        baseRef: e.base,
        prompt: `Apply the reviewed range ${e.reviewedBase}..${e.head} onto ${e.base} (${mergeMethod}).`,
        metadata: {
          deterministic: true,
          requireSignature: policy.requireSignature,
          replayChange: policy.conflicts,
          targetBranch: lane.base,
          regenerate: policy.regenerate,
          answers,
          mergeMethod,
          mergeHead: e.head,
          reviewedBase: e.reviewedBase,
          assisted: agentOf(source),
          mergeMessage:
            input.messages?.title ??
            previous?.metadata.mergeMessage ??
            sourceMessage(source),
          subjects: e.subjects,
        },
      },
      MERGE_QUEUE_ACTOR
    );
  }
}

/** This node signs only the commit it expects of another node. If that node
 * got no signature, the same step runs here, with what the queue gave the job
 * and nothing the other node reported.
 * @param {ModuleContext} ctx - Leader
 * @param {QueueWork} work - Active integration
 * @param {{policy:Awaited<ReturnType<typeof policyFor>>,source:Job,job:Job}} ended - History policy, reviewed job and ended candidate job
 * @returns {Promise<boolean>} Whether the candidate is built again here */
const buildHere = async (ctx, work, { policy, source, job }) => {
  const again = await refusedLending(ctx, job);
  if (!again) {
    return false;
  }
  const place = await placeAgain(ctx, policy);
  work.entry.history = [...(work.entry.history ?? []), again.why].slice(-20);
  await enqueueIntegration(ctx, work, policy, { source, place, ...again });
  return true;
};

/** The entry's repair or review, and whether it still runs.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Active entry
 * @returns {Promise<{ waiting: boolean; active: undefined; } | { waiting: boolean; active: Job; }>} Whether it waits, and the job that works on the entry.
 */
async function activeRepair(ctx, e) {
  if (!e.repair?.active) {
    return { waiting: false, active: undefined };
  }
  const active = await ctx.services.jobs.get(e.repair.active);
  const waiting = ['queued', 'leased', 'running'].includes(active.state);
  if (waiting) {
    await expire(ctx, active, e.repair.review === active.id);
  }
  return { waiting, active };
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Job} source - Reviewed job
 * @param {QueueWork} work - Active integration
 * @returns {Promise<void>}
 */
export async function check(ctx, p, source, work) {
  const { entry: e } = work;
  const { jobs } = ctx.services;
  const policy = await policyFor(ctx, p);
  const job = await jobs.get(e.integration ?? '');
  await assertHooksRun(ctx, job);
  if (['queued', 'leased', 'running'].includes(job.state)) {
    return;
  }
  // A pass can lose its save after it queued the next worker. Wait for that one
  // instead of deciding again on the old result.
  const key = trainKey(source.metadata.mergeSource, work.lane.base, e.id);
  const orphaned = await stillRuns(ctx, key);
  if (orphaned) {
    return;
  }
  const here = await buildHere(ctx, work, { policy, source, job });
  if (here) {
    return;
  }
  await assertJudged(ctx, job, 'integration');
  const request = { ctx, e, policy, source };
  const { waiting, active } = await activeRepair(ctx, e);
  if (waiting) {
    return;
  }
  const remote = await access(ctx, p, work.cleanup, e);
  const { options } = remote;
  let current = e.base;
  if (!e.stackedOn) {
    current = await readBase(p.source, work.lane.base, options);
  }
  if (!current) {
    throw conflict('Missing base');
  }
  if (current !== e.base && (e.repair || job.metadata.baseCommit !== current)) {
    return requeue(work, policy, ctx.clock.now());
  }
  pinCheckout(e, job, current);
  if (active) {
    const answers = await response(request, active, job);
    if (answers) {
      await enqueueIntegration(ctx, work, policy, { source, answers });
    }
    return;
  }
  return schedule(request, job, work, { ...remote, p });
}

/** @param {RepairRequest} request - Active entry
 * @param {Job} job - Replay
 * @param {QueueWork} work - Lease
 * @param {Awaited<ReturnType<typeof access>> & {p:Project}} remote - Remote access */
async function schedule(request, job, work, { options, grant, p }) {
  const { ctx, source, e, policy } = request;
  const mergeMethod = landingMethod(e, policy.mergeMethod);
  const current = e.base ?? '';
  if (
    !e.stackedOn &&
    cleanIntegration(job, current, source.metadata.mergeSource) &&
    resolved(job)
  ) {
    await git(['init', '--bare', '--quiet'], options);
    await fetchHistory(options, p.source, work.lane.base, current);
    const verified = await contains(
      options,
      { source: p.source, tip: current },
      e
    );
    if (verified) {
      equivalent(e, current, work.lane.base);
      return;
    }
    if (verified === undefined) {
      throw conflict('Reviewed head temporarily unavailable');
    }
    throw conflict(unconfirmed);
  }
  // Conflicts between members get repaired on the real base, one at a time.
  const { replay } = job.metadata;
  if (e.leader && replay && (!replay.equivalent || replay.files.length)) {
    throw conflict('Reviewed changes conflict with the batch');
  }
  const pending = await inspectReplay(request, job);
  if (Array.isArray(pending)) {
    await enqueueIntegration(ctx, work, policy, { source, answers: pending });
  }
  if (pending) {
    return;
  }
  validateIntegration(job, e, source.metadata.mergeSource, mergeMethod);
  if (policy.requireSignature) {
    await assertSigned(ctx, p, { e, job }, { grant, options });
  }
  await noteCandidateChange(options, { entry: e, project: p, policy });
  await planChecks(ctx, options, { p, lane: work.lane, entry: e, policy });
  await enqueueChecks(ctx, p, work, policy);
}
/** Batches run their checks once for all members, so a member only waits.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork & {alone?:boolean}} work - Entry with a candidate, alone if nothing joined its batch
 * @param {Policy} policy - Checks and batch limits */
export async function enqueueChecks(ctx, p, work, policy) {
  const { lane, entry: e, alone } = work;
  const { checks } = policy;
  e.state = 'checking';
  e.checks = [];
  if (e.leader) {
    return;
  }
  if (!alone && opensBatch(lane, e, policy)) {
    e.batch = { ids: [e.id], opened: ctx.clock.now() };
    return;
  }
  if (checks.length) {
    await startChecks(ctx, p, e, { ref: e.candidate, policy });
  }
}
