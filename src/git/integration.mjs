/** @import {Project} from '#services/types.d.ts' */
import { conflict, isVespiaryError } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';

import {
  equivalent,
  cleanIntegration,
  completeReport,
  contains,
} from './equivalence.mjs';
import { validateIntegration } from './evidence.mjs';
import { unreviewedParents, verifyRange } from './fast-forward.mjs';
import {
  access,
  readBase,
  fetchHistory,
  reviewedTip,
  includesCommit,
  signer,
} from './land.mjs';
import { trainKey } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
import { requeue } from './queue-retry.mjs';
import { inspectReplay, response } from './repair.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */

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
    return equivalent(e, base);
  }
  await git(['init', '--bare', '--quiet'], options);
  await git(['fetch', '--no-tags', '--', p.source, base, e.head], options);
  // A fast-forward lands every commit above the target, so the reviewed diff
  // must start at or below it.
  let direct = await coversRange(options, e, base);
  if (direct && policy.requireSignature) {
    const publicKey = await signer(ctx, grant);
    direct = await signed(options, `${base}..${e.head}`, publicKey);
  }
  if (direct) {
    const { branch, tip } = await reviewedTip(p.source, source, options);
    if (tip !== e.head) {
      throw conflict('Reviewed branch moved');
    }
    Object.assign(e, { direct: true, branch, candidate: e.head });
    return enqueueChecks(ctx, p, e, policy.checks);
  }
  await assertParents(options, e, base, policy.mergeMethod);
  if (e.reviewedBase && e.reviewedBase !== base) {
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
  await enqueueIntegration(ctx, work, policy, { source });
}

/** Landing would refuse these commits, while a fresh integration gets signed.
 * @param {import('#executor/types.d.ts').GitOptions & {cwd:string}} options - Private repo
 * @param {string} range - Incoming commits
 * @param {string|null|undefined} publicKey - Accepted signer */
async function signed(options, range, publicKey) {
  try {
    await verifyRange(options, range, publicKey);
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
async function coversRange(options, { head, reviewedBase }, base) {
  if (!reviewedBase) {
    return false;
  }
  const descends = await includesCommit(options, head, base);
  if (!descends) {
    return false;
  }
  return includesCommit(options, base, reviewedBase);
}

/** A merge brings in every ancestor of the reviewed head.
 * @param {import('#executor/types.d.ts').GitOptions} options - Private repo
 * @param {import('./merge.mjs').Entry} e - Reviewed work
 * @param {string} base - Target tip
 * @param {string} method - History policy */
async function assertParents(options, { reviewedBase }, base, method) {
  if (method !== 'keep' || !reviewedBase) {
    return;
  }
  const landed = await includesCommit(options, base, reviewedBase);
  if (!landed) {
    throw conflict(unreviewedParents);
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {QueueWork} work - Active entry
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - History policy
 * @param {{source:import('#services/types.d.ts').Job,answers?:string[]}} input - Reviewed job and optional resolutions */
async function enqueueIntegration(ctx, work, policy, { source, answers }) {
  const { entry: e, lane } = work;
  const { kv, jobs } = ctx.services;
  const key = trainKey(source.metadata.mergeSource, lane.base, e.id);
  const running = await kv.get('merge.train', key);
  if (running) {
    const previous = await jobs.get(running).catch(error => {
      if (!isVespiaryError(error) || error.code !== 'E_NOT_FOUND') {
        throw error;
      }
      return null;
    });
    if (previous && ['queued', 'leased', 'running'].includes(previous.state)) {
      return;
    }
  }
  e.started ??= ctx.clock.now();
  const replayChange = policy.conflicts && Boolean(e.reviewedBase);
  const range = e.reviewedBase
    ? `Inspect the full diff from ${e.reviewedBase} to ${e.head}, including any changes reverted on the target.`
    : 'Establish the original reviewed range from the work history. Report BLOCKER if uncertain.';
  const integration = await ctx.services.queue.enqueue(
    {
      project: source.projectId,
      parentId: e.id,
      maxAttempts: 1,
      title: `Integrate ${e.id}`,
      mode: 'rw',
      baseRef: e.base,
      prompt:
        policy.mergeMethod !== 'squash'
          ? `Inspect the reviewed change at ${e.head} for integration onto the pinned base. Leave the checkout clean. The executor will perform the ${policy.mergeMethod} operation. Start your answer with INTEGRATED alone on a line or BLOCKER if unsafe.`
          : `Apply the complete reviewed change at ${e.head} onto this checkout of the pinned base as a single squash. ${range} Preserve both sides' intent including fixes. Leave changes uncommitted. Only if the entire change is already present, leave the checkout clean and reply with exactly these two lines:\n${completeReport}\nIf unresolved, report BLOCKER on the first line. Otherwise start your final answer with INTEGRATED on a line by itself.`,
      metadata: {
        deterministic: replayChange || Boolean(e.rebases && e.reviewedBase),
        replayChange,
        targetBranch: lane.base,
        regenerate: policy.regenerate,
        answers,
        mergeMethod: policy.mergeMethod,
        mergeHead: e.head,
        reviewedBase: e.reviewedBase,
        mergeMessage: source.metadata.subjectBody ?? source.title,
      },
    },
    { by: 'merge-queue' }
  );
  await kv.set('merge.train', key, integration.id);
  e.integration = integration.id;
  e.state = 'rebasing';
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
  if (['queued', 'leased', 'running'].includes(job.state)) {
    return;
  }
  const request = { ctx, e, policy, source };
  let active;
  if (e.repair?.active) {
    active = await jobs.get(e.repair.active);
    if (['queued', 'leased', 'running'].includes(active.state)) {
      await expire(ctx, active);
      return;
    }
  }
  const { options } = await access(ctx, p, work.cleanup, e);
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
  return schedule(request, job, work, { options, p });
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
 * @param {{options:import('#executor/types.d.ts').GitOptions,p:Project}} remote - Remote access */
async function schedule(request, job, work, { options, p }) {
  const { ctx, source, e, policy } = request;
  const { checks, mergeMethod } = policy;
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
      equivalent(e, current);
      return;
    }
  }
  const pending = await inspectReplay(request, job);
  if (pending) {
    return;
  }
  validateIntegration(job, e, source.metadata.mergeSource, mergeMethod);
  e.agentMade = job.metadata.deterministic !== true;
  await enqueueChecks(ctx, p, e, checks);
}
/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {import('./merge.mjs').Entry} e - Candidate
 * @param {string[][]} checks - Project checks */
async function enqueueChecks(ctx, p, e, checks) {
  const { queue } = ctx.services;
  const actor = { by: 'merge-queue' };
  const common = { project: p.id, parentId: e.id, maxAttempts: 1 };
  e.checks = [];
  if (checks.length) {
    for (const baseRef of [e.base, e.candidate]) {
      const run = await queue.enqueue(
        {
          ...common,
          title: `Check ${baseRef}`,
          mode: 'ro',
          baseRef,
          prompt: 'Run project merge checks',
          metadata: { checks },
        },
        actor
      );
      e.checks.push(run.id);
    }
  }
  e.state = 'checking';
}
/** @param {ModuleContext} ctx - Leader
 * @param {import('#services/types.d.ts').Job} job - Waiting worker */
async function expire(ctx, job) {
  if (job.state === 'queued' && ctx.clock.now() - job.createdAt > 180000) {
    await ctx.services.queue.cancel(job.id, { by: 'merge-queue' });
  }
}
