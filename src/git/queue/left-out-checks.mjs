/** What happens after a landing that left checks out: what nothing has run is
 * run, and a failure marks the landing that was thought not to need it. */

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { countChecks, enqueueCheck } from './check-jobs.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { PlanRecord } from '#services/check-plan-records.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane } from './types.d.ts' */

const WAITING = new Set(['queued', 'leased', 'running']);

/** Nothing else would say so: a change can make its own check hang.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {PlanRecord} record - Whose later run is over */
async function tellSilent({ services }, p, record) {
  const names = await services.checkHistory.silentChecks(p.id, record);
  if (!names.length) {
    return;
  }
  await services.eventsLog.append('alert', {
    subject: { kind: 'project', id: p.id },
    data: {
      level: 'warn',
      kind: 'checks.left-out',
      projectId: p.id,
      alertTitle: 'A check did not finish after landing',
      text: `${names.join(', ')} ran after ${record.sha.slice(0, 12)} landed and ended without a result, so nothing says that it passes there.`,
    },
  });
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Queue
 * @param {string} branch - Where it lands */
async function settle(ctx, p, lane, branch) {
  const { jobs, checkHistory, eventsLog } = ctx.services;
  const { wrong, run, read } = await checkHistory.settlePlans(p.id, branch);
  for (const { entry, sha, names, unseen } of wrong) {
    const e = lane.entries.find(item => item.id === entry);
    if (e?.plan?.candidate === sha) {
      e.plan.wrong = names;
    }
    if (unseen.length) {
      const failed = unseen.map(
        ({ name, red }) => `${name} failed on ${red.slice(0, 12)}`
      );
      await eventsLog.append('alert', {
        subject: { kind: 'project', id: p.id },
        data: {
          level: 'warn',
          kind: 'checks.left-out',
          projectId: p.id,
          alertTitle: 'A check failed after landing',
          text: `${failed.join(', ')}, but ${sha.slice(0, 12)} was thought not to need ${unseen.length > 1 ? 'them' : 'it'}.`,
        },
      });
    }
  }
  for (const record of read) {
    const job = await jobs.get(String(record.job)).catch(() => undefined);
    if (job && WAITING.has(job.state)) {
      continue;
    }
    // Its rows are read by the next pass.
    if (job) {
      await countChecks(ctx, lane, [record.sha], [job.id]);
    }
    await tellSilent(ctx, p, record);
    await checkHistory.planRan(p.id, record, { done: true });
  }
  if (lane.paused) {
    return;
  }
  for (const record of run) {
    // The work of one can be deleted, which must not hold up the others.
    await runLater(ctx, p, record).catch(error => {
      ctx.log.warn(
        { err: error, id: record.entry },
        'Could not run left-out checks'
      );
    });
  }
}

/** Run on the landed commit what nothing ran, on the leader, so not on the node
 * that only did the work.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {PlanRecord} record - Landed, with those checks */
async function runLater(ctx, p, record) {
  const { kv, checkHistory } = ctx.services;
  await kv.transaction(async () => {
    const job = await enqueueCheck(
      ctx,
      p,
      { id: record.entry },
      {
        ref: record.sha,
        checks: record.left.map(item => item.run),
        nodeAffinity: ctx.nodeId,
      }
    );
    await checkHistory.planRan(p.id, record, { job });
  });
}

/** Learn what came of earlier plans, and run what nothing has run.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Queue that is saved afterwards */
export async function settleChecks(ctx, p, lane) {
  try {
    await settle(ctx, p, lane, qualifiedBranchName(lane.base));
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not follow up on left-out checks');
  }
}
