import { readerFor, checkRunsSchema } from '#executor/check-report.mjs';
import { localItem } from '#services/check-results.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { MERGE_QUEUE_ACTOR, NO_SLOT } from './constants.mjs';
import { compare } from './evidence.mjs';
import { chooseRun, entryPolicy } from './planned-checks.mjs';
import { digest } from './policy.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */
/** @import { Entry, Lane } from './types.d.ts' */
/** @import { Policy } from './retry.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{id?:string}} e - Work the checks belong to, if any
 * @param {{ref:string|undefined,checks:string[][],comparison?:object,setup?:string,maxAttempts?:number,blames?:string,nodeAffinity?:string}} target - Commit, project checks, a setup command the project does not have yet, how often a lost run starts, the work whose fault a failure is, which only a commit of that work alone can say, and a node that has to run it
 * @returns {Promise<string>} New check job */
export const enqueueCheck = async (
  ctx,
  p,
  e,
  { ref, checks, setup, comparison, maxAttempts = 1, blames, nodeAffinity }
) => {
  const run = await ctx.services.queue.enqueue(
    {
      project: p.id,
      parentId: e.id,
      maxAttempts,
      title: `Check ${ref ?? 'the default branch'}`,
      mode: 'ro',
      baseRef: ref,
      nodeAffinity,
      prompt: 'Run project merge checks',
      metadata: { checks, setup, comparison, blames },
    },
    MERGE_QUEUE_ACTOR
  );

  return run.id;
};

/** Always a new run. An old report would blame the change for a service that
 * broke since then.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry on that target
 * @param {Policy} policy - Checks */
const checkTarget = async (ctx, p, e, { checks }) => {
  const id = await enqueueCheck(ctx, p, e, { ref: e.base, checks });
  e.checks = [id, ...(e.checks ?? [])];
};

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry, with the check of its target if that ran before
 * @param {{ref:string|undefined,policy:Policy}} candidate - Commit and project checks */
export async function startChecks(ctx, p, e, { ref, policy: queue }) {
  const policy = chooseRun(queue, p, e);
  const readers = policy.checks.map(
    argv => readerFor(argv, policy.checkReaders) ?? null
  );
  if (readers.some(Boolean)) {
    if (!e.checks?.length) {
      const target = await enqueueCheck(ctx, p, e, {
        ref: e.base,
        checks: policy.checks,
        comparison: { readers },
      });
      e.checks = [target];
    }
    return;
  }
  // A red target pauses the queue whatever the candidate does.
  if (policy.pauseOnRedBase && !e.checks?.length) {
    await checkTarget(ctx, p, e, policy);
  }
  const { checks } = policy;
  // A batch is checked at the commit of a later member.
  const blames = ref === e.candidate ? e.id : undefined;
  const id = await enqueueCheck(ctx, p, e, { ref, checks, blames });
  e.checks = [...(e.checks ?? []), id];
}

/** Compare the results. Only a candidate that fails needs the target, which
 * tells whether the failure is new.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} e - Entry with check jobs
 * @param {Policy} queue - Checks */
export async function judge(ctx, p, e, queue) {
  const policy = entryPolicy(queue, e);
  if (
    e.checks?.length === 1 &&
    policy.checks.some(argv => readerFor(argv, policy.checkReaders))
  ) {
    const target = await ctx.services.jobs.get(e.checks[0]);
    if (['queued', 'leased', 'running'].includes(target.state)) {
      return;
    }
    const targetRuns = checkRunsSchema.safeParse(
      target.metadata.checkRuns
    ).data;
    const readers = policy.checks.map(
      argv => readerFor(argv, policy.checkReaders) ?? null
    );
    const id = await enqueueCheck(ctx, p, e, {
      ref: e.candidate,
      checks: policy.checks,
      comparison: { readers, checkBase: e.base, targetRuns },
      blames: (e.batch?.probe ?? 1) === 1 ? e.id : undefined,
    });
    e.checks.push(id);
    return;
  }
  const unknown = await compare(ctx, e, policy, digest(p.source));
  if (unknown) {
    await checkTarget(ctx, p, e, policy);
  }
}

/** A check ran something only if it ran to its end, on a commit that landed.
 * @param {Record<string,string[]>} ran - By step, the commits to add to
 * @param {Job} job - Check of the landing
 * @param {string[]} commits - What landed */
function noteRan(ran, { state, baseRef, metadata }, commits) {
  if (state === 'succeeded' && commits.includes(String(baseRef))) {
    for (const command of metadata.checks ?? []) {
      (ran[localItem(command)] ??= []).push(String(baseRef));
    }
  }
}

/** Remember how the checks of commits on the branch went, also those before a
 * retry. No result is worth stopping the queue for.
 * @param {ModuleContext} ctx - Leader
 * @param {{project:string,base:string,at?:number}} lane - Where the queue lands.
 * `at` is when the commits landed, for a check that ran after that: ending late
 * makes it no newer than what a later landing showed.
 * @param {string[]} commits - What is on that branch
 * @param {string[]} own - Check jobs that are known */
export async function countChecks({ services, log }, lane, commits, own) {
  const { jobs, checkHistory } = services;
  const branch = qualifiedBranchName(lane.base);
  /** @type {Record<string,string[]>} */
  const ran = {};
  try {
    const earlier = await checkHistory.waitingJobs(lane.project, commits);
    // A pass is kept of a test that failed before, so the failure comes first.
    for (const id of new Set([...earlier, ...own])) {
      // Its record can be deleted.
      const job = await jobs.get(id).catch(() => undefined);
      if (job) {
        const dated = lane.at ? { ...job, finishedAt: lane.at } : job;
        await checkHistory.countLanded(dated, branch, commits);
        noteRan(ran, job, commits);
      }
    }
    await checkHistory.countWaiting(lane.project, branch, commits);
  } catch (error) {
    log.warn({ err: error }, 'Could not keep check results');
  }
  // Also after a fault above: what was not noted as run is run afterwards.
  try {
    await checkHistory.planLanded(lane.project, branch, { commits, ran });
  } catch (error) {
    log.warn({ err: error }, 'Could not note what landed without a check');
  }
}

/** @param {Entry} e - Work with check jobs
 * @returns {boolean} Whether its results are compared, for what it is now */
const isJudged = e =>
  Boolean(e.base) && e.checkedHead === e.candidate && e.checkedBase === e.base;

/** The target counts once the change was compared with it. Below work that has
 * not landed it is no commit of the branch yet.
 * @param {ModuleContext} ctx - Leader
 * @param {{project:string,base:string}} lane - Where the queue lands
 * @param {Entry} e - Judged work */
export async function countTarget(ctx, lane, e) {
  const [target, change] = e.checks ?? [];
  if (change && e.base && isJudged(e) && !e.stackedOn) {
    await countChecks(ctx, lane, [e.base], [target]);
  }
}

/** Judge work outside a batch, which is done once its state or an error says so.
 * Work that waits for the host is judged in every pass, and counts once.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{lane:Lane,entry:Entry}} work - Entry with check jobs
 * @param {Policy} policy - Checks */
export async function judgeAlone(ctx, p, { lane, entry }, policy) {
  const known = isJudged(entry);
  try {
    await judge(ctx, p, entry, policy);
  } catch (error) {
    await countTarget(ctx, lane, entry);
    throw error;
  }
  if (!known && entry.state !== 'checking') {
    await countTarget(ctx, lane, entry);
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Job} job - Waiting worker
 * @param {boolean} review - Give the sole reviewer time for a busy slot */
export async function expire(ctx, job, review) {
  const wait = (review ? 15 : 3) * 60000;
  if (job.state === 'queued' && ctx.clock.now() - job.createdAt > wait) {
    await ctx.services.queue.cancel(job.id, {
      ...MERGE_QUEUE_ACTOR,
      reason: NO_SLOT,
    });
  }
}
