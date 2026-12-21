/** @import {Project} from '#services/types.d.ts' */
import { isVespiaryError } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';

import {
  equivalent,
  cleanIntegration,
  completeReport,
  contains,
} from './equivalence.mjs';
import { validateIntegration } from './evidence.mjs';
import { access, readBase, fetchHistory } from './land.mjs';
import { leaseKey } from './queue-lease.mjs';
import { policyFor } from './queue-policy.mjs';
import { requeue } from './queue-retry.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {QueueWork} from './land.mjs' */

/** @param {ModuleContext} ctx - Leader
 * @param {QueueWork} work - Active entry
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - History policy
 * @param {import('#services/types.d.ts').Job} source - Reviewed job */
export async function integrate(ctx, work, policy, source) {
  const { entry: e, lane } = work;
  const { kv, jobs } = ctx.services;
  const key = leaseKey(source.metadata.mergeSource, lane.base);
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
      baseRef: lane.base,
      prompt:
        policy.mergeMethod !== 'squash'
          ? `Inspect the reviewed change at ${e.head} for integration onto the current target tip. Leave the checkout clean. The executor will perform the ${policy.mergeMethod} operation. Start your answer with INTEGRATED alone on a line or BLOCKER if unsafe.`
          : `Apply the complete reviewed change at ${e.head} onto this checkout of the current target tip as a single squash. ${range} Preserve both sides' intent including fixes. Leave changes uncommitted. Only if the entire change is already present, leave the checkout clean and reply with exactly these two lines:\n${completeReport}\nIf unresolved, report BLOCKER on the first line. Otherwise start your final answer with INTEGRATED on a line by itself.`,
      metadata: {
        deterministic: Boolean(e.rebases),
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
  const { jobs, queue } = ctx.services;
  const policy = await policyFor(ctx, p);
  const { checks, mergeMethod } = policy;
  const actor = { by: 'merge-queue' };
  const common = { project: p.id, parentId: e.id, maxAttempts: 1 };
  const job = await jobs.get(e.integration ?? '');
  if (['queued', 'leased', 'running'].includes(job.state)) {
    return;
  }
  const { options } = await access(ctx, p, work.cleanup, e);
  const current = await readBase(p.source, work.lane.base, options);
  const m = job.metadata;
  if (
    /checkout is at [a-f0-9]+, not the requested (?:base )?[a-f0-9]+/i.test(
      [job.resultSummary, job.error].join(' ')
    ) ||
    (m.baseCommit && current !== m.baseCommit)
  ) {
    return requeue(work, policy, ctx.clock.now());
  }
  if (m.baseCommit === current) {
    e.base = current;
  }
  if (cleanIntegration(job, current, source.metadata.mergeSource)) {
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
  validateIntegration(job, e, source.metadata.mergeSource, mergeMethod);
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
