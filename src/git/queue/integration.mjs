/** @import {Project} from '#services/types.d.ts' */
import { conflict, isVespiaryError } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';
import { mergeReviewed } from '#executor/landing-rule.mjs';
import { NO_HOOKS } from '#services/queue/node-holds.mjs';

import { opensBatch } from './batch.mjs';
import {
  placeAgain,
  placeEntry,
  prepareCandidate,
  recordCandidate,
  refusedLending,
} from './candidate-plan.mjs';
import { assertSigned } from './candidate-signature.mjs';
import { startChecks } from './check-jobs.mjs';
import { equivalent, cleanIntegration, contains } from './equivalence.mjs';
import { validateIntegration } from './evidence.mjs';
import { verifyRange } from './fast-forward.mjs';
import { heldRepairs } from './hygiene.mjs';
import {
  access,
  readBase,
  fetchHistory,
  reviewedTip,
  signer,
} from './land.mjs';
import { trainKey } from './lease.mjs';
import { policyFor } from './policy.mjs';
import { inspectReplay, response } from './repair.mjs';
import { requeue } from './retry.mjs';
import {
  assertCandidate,
  assertRange,
  includesCommit,
  landingMethod,
} from './reviewed-range.mjs';
import { unconfirmed } from './summary.mjs';
import { assertJudged } from './unjudged.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */
/** @import {Policy} from './retry.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueueWork} work - Work pinned to a predecessor or the remote
 * @param {import('#services/types.d.ts').Job} source - Reviewed job */
export async function integrate(ctx, p, work, source) {
  const { entry: e, lane, cleanup } = work;
  const policy = await policyFor(ctx, p);
  const { options, grant } = await access(ctx, p, cleanup, e);
  if (!e.stackedOn) {
    e.base = await readBase(p.source, lane.base, options);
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
  e.repairs = await heldRepairs(ctx, options, lane, { entry: e, source });
  // A fast-forward lands every commit above the target, so the reviewed diff
  // must start at or below it.
  let direct = await coversRange(options, e, base);
  if (direct && policy.requireSignature) {
    const publicKey = await signer(ctx, grant);
    const range = `${base}..${e.head}`;
    direct = await passes(() => verifyRange(options, range, publicKey));
  }
  if (direct) {
    const { head, reviewedBase } = e;
    const target = { expected: base, head, reviewed: head, reviewedBase };
    direct = await passes(() =>
      assertCandidate(options, { ...target, method: 'direct' })
    );
  }
  if (direct) {
    const { branch, tip } = await reviewedTip(p.source, source, options);
    if (tip !== e.head) {
      throw conflict('Reviewed branch moved');
    }
    Object.assign(e, { direct: true, branch, candidate: e.head });
    return enqueueChecks(ctx, p, work, policy);
  }
  const method = landingMethod(e, policy.mergeMethod);
  await assertRange(options, e, base, method);
  // The queue works out here what a clean candidate holds, so that only this
  // commit gets the project's signature on another node.
  const place = await prepareCandidate(ctx, options, {
    source,
    policy,
    work: {
      base,
      head: e.head,
      fork: String(e.reviewedBase),
      method,
      replays: Boolean(policy.conflicts),
      leader: Boolean(e.leader),
      title: source.metadata.subjectBody ?? source.title,
    },
    target: lane.base,
  });
  await noteOverlap(options, e, base);
  await enqueueIntegration(ctx, work, policy, { source, place });
}

/** @param {import('#executor/types.d.ts').GitOptions} options - Private repo
 * @param {import('./merge.mjs').Entry} e - Reviewed work
 * @param {string} base - Target tip */
async function noteOverlap(options, e, base) {
  if (!e.reviewedBase || e.reviewedBase === base) {
    return;
  }
  const changed = await git(
    ['diff', '--no-renames', '--name-only', '-z', e.reviewedBase, base],
    options
  );
  const files = await git(
    ['diff', '--no-renames', '--name-only', '-z', e.reviewedBase, e.head],
    options
  );
  const paths = new Set(changed.split('\0'));
  if (!files.split('\0').some(file => file && paths.has(file))) {
    e.history = [
      ...(e.history ?? []),
      `No overlapping files at ${base}. Preparing a fresh candidate.`,
    ].slice(-20);
  }
}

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

/** @param {import('#executor/types.d.ts').GitOptions} options - Private repo
 * @param {import('./merge.mjs').Entry} e - Reviewed work
 * @param {string} base - Target tip */
async function coversRange(options, { head, reviewedBase, reworked }, base) {
  // The history of a fix can hold a rejected commit.
  if (!reviewedBase || reworked) {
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
async function stillRuns(ctx, key) {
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
}

/** @param {ModuleContext} ctx - Leader
 * @param {QueueWork} work - Active entry
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - History policy
 * @param {{source:import('#services/types.d.ts').Job,answers?:string[],place?:import('./candidate-plan.mjs').Place}} input - Reviewed job, optional resolutions and where a clean candidate may be built */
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
  const queued = { entry: e.id, target: lane.base, train: key };
  const integration = await kv.transaction(async () => {
    const job = await enqueueCandidate();
    await recordCandidate(ctx, job, { plan, answers }, queued);
    await kv.set('merge.train', key, job.id);
    return job;
  });
  e.integration = integration.id;
  e.state = 'rebasing';

  /** No agent reads the prompt: the executor applies the range with Git. */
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
          mergeMessage: source.metadata.subjectBody ?? source.title,
        },
      },
      { by: 'merge-queue' }
    );
  }
}

/** This node signs only the commit it expects of another node. If that node
 * got no signature, the same step runs here, with what the queue gave the job
 * and nothing the other node reported.
 * @param {ModuleContext} ctx - Leader
 * @param {QueueWork} work - Active integration
 * @param {{policy:Awaited<ReturnType<typeof policyFor>>,source:import('#services/types.d.ts').Job,job:import('#services/types.d.ts').Job}} ended - History policy, reviewed job and ended candidate job
 * @returns {Promise<boolean>} Whether the candidate is built again here */
async function buildHere(ctx, work, { policy, source, job }) {
  const again = await refusedLending(ctx, job);
  if (!again) {
    return false;
  }
  const place = await placeAgain(ctx, policy);
  work.entry.history = [...(work.entry.history ?? []), again.why].slice(-20);
  await enqueueIntegration(ctx, work, policy, { source, place, ...again });
  return true;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {import('#services/types.d.ts').Job} source - Reviewed job
 * @param {QueueWork} work - Active integration */
export async function check(ctx, p, source, work) {
  const { entry: e } = work;
  const { jobs } = ctx.services;
  const policy = await policyFor(ctx, p);
  const job = await jobs.get(e.integration ?? '');
  if (job.state === 'queued') {
    await assertHooksRun(ctx, job);
  }
  if (['queued', 'leased', 'running'].includes(job.state)) {
    return;
  }
  const here = await buildHere(ctx, work, { policy, source, job });
  if (here) {
    return;
  }
  await assertJudged(ctx, job, 'integration');
  const request = { ctx, e, policy, source };
  let active;
  if (e.repair?.active) {
    active = await jobs.get(e.repair.active);
    if (['queued', 'leased', 'running'].includes(active.state)) {
      // Another model can take over a repair, but nobody else the review.
      if (e.repair.review !== active.id) {
        await expire(ctx, active);
      }
      return;
    }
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

/** A worker that no node can run because of Git hooks would stay queued for
 * good. A node that drains or is silent may still come back for it.
 * @param {ModuleContext} ctx - Leader
 * @param {import('#services/types.d.ts').Job} job - Queued worker
 * @param {string} [failure] - What the worker was to repair */
export async function assertHooksRun(ctx, job, failure) {
  const { nodes, queue } = ctx.services;
  const all = await nodes.list();
  const lastSeenAt = ctx.clock.now();
  const hold = await queue.jobHold(
    job.id,
    all.map(node => ({ ...node, draining: false, lastSeenAt }))
  );
  if (hold === NO_HOOKS) {
    await queue.cancel(job.id, { by: 'merge-queue' });
    const reason = 'No matching node has the agent user that Git hooks need';
    throw conflict(failure ? `${failure}. ${reason}` : reason);
  }
}

/** @param {import('./merge.mjs').Entry} e - Active entry
 * @param {import('#services/types.d.ts').Job} job - Integration
 * @param {string} current - Base the worker had to check out */
function pinCheckout(e, job, current) {
  const { baseCommit } = job.metadata;
  if (
    /checkout is at [a-f0-9]+, not the requested (?:base )?[a-f0-9]+/i.test(
      [job.resultSummary, job.error].join(' ')
    ) ||
    (baseCommit && current !== baseCommit)
  ) {
    throw conflict(`Integration checkout mismatch. Expected ${current}`);
  }
  if (baseCommit === current) {
    e.base = current;
  }
}

/** @param {import('./repair.mjs').Request} request - Active entry
 * @param {import('#services/types.d.ts').Job} job - Replay
 * @param {QueueWork} work - Lease
 * @param {Awaited<ReturnType<typeof access>> & {p:Project}} remote - Remote access */
async function schedule(request, job, work, { options, grant, p }) {
  const { ctx, source, e, policy } = request;
  const mergeMethod = landingMethod(e, policy.mergeMethod);
  const current = e.base ?? '';
  if (
    !e.stackedOn &&
    cleanIntegration(job, current, source.metadata.mergeSource) &&
    !job.metadata.replay?.hunks?.some(
      (/** @type {import('#executor/conflict-hunks.mjs').Hunk} */ h) =>
        h.resolution === undefined
    )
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
  if (pending) {
    return;
  }
  validateIntegration(job, e, source.metadata.mergeSource, mergeMethod);
  if (policy.requireSignature) {
    await assertSigned(ctx, p, { e, job }, { grant, options });
  }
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

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{id?:string}} e - Work the checks belong to, if any
 * @param {{ref:string|undefined,checks:string[][],setup?:string,maxAttempts?:number}} target - Commit, project checks, a setup command the project does not have yet, and how often a lost run starts
 * @returns {Promise<string>} Check job */
export async function enqueueCheck(
  ctx,
  p,
  e,
  { ref, checks, setup, maxAttempts = 1 }
) {
  const run = await ctx.services.queue.enqueue(
    {
      project: p.id,
      parentId: e.id,
      maxAttempts,
      title: `Check ${ref ?? 'the default branch'}`,
      mode: 'ro',
      baseRef: ref,
      prompt: 'Run project merge checks',
      metadata: { checks, setup },
    },
    { by: 'merge-queue' }
  );
  return run.id;
}
/** @param {ModuleContext} ctx - Leader
 * @param {import('#services/types.d.ts').Job} job - Waiting worker */
async function expire(ctx, job) {
  if (job.state === 'queued' && ctx.clock.now() - job.createdAt > 180000) {
    await ctx.services.queue.cancel(job.id, { by: 'merge-queue' });
  }
}
