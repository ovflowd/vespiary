/** What happens after a landing that left checks out: what nothing has run is
 * run, and a failure marks the landing that was thought not to need it. */

import { WAIT_MS } from '#services/check-plan-records.mjs';
import { isRepairOn } from '#services/ci-repair-limits.mjs';
import { runsProviderJobs } from '#services/nodes.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { askToLeaveOut } from './ask-left-out.mjs';
import { countChecks, enqueueCheck } from './check-jobs.mjs';
import { policyFor } from './policy.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { PlanRecord } from '#services/check-plan-records.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Lane } from './types.d.ts' */

const WAITING = new Set(['queued', 'leased', 'running']);

/** The node for what a change leaves out: the leader, or else another one that
 * could lead, as a satellite's pass proves nothing.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Its labels
 * @returns {Promise<string|undefined>} None if no node can take the run */
export async function laterNode({ services, nodeId }, { labels }) {
  const { provider } = await services.settings.get('swarm');
  const nodes = await services.nodes.list();
  const able = nodes.filter(
    node =>
      node.role !== 'satellite' &&
      !node.draining &&
      node.capacity !== 0 &&
      node.capabilities.includes('agents') &&
      runsProviderJobs(node.platform, provider) &&
      labels.every(label => node.labels.includes(label))
  );
  return (able.find(node => node.id === nodeId) ?? able[0])?.id;
}

/** A run that waits for a node that is gone or busy says nothing either.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {PlanRecord} record - Landed days ago, with checks that have not run */
async function tellWaiting({ services, clock }, p, record) {
  const { jobs, checkHistory, eventsLog } = services;
  let job;
  if (record.job) {
    job = await jobs.get(record.job).catch(() => undefined);
  }
  const over = record.job && !(job && WAITING.has(job.state));
  const since = job?.createdAt ?? Number(record.landedAt);
  if (over || clock.now() - since <= WAIT_MS) {
    return;
  }
  const names = record.left.map(item => item.name).join(', ');
  await eventsLog.append('alert', {
    subject: { kind: 'project', id: p.id },
    data: {
      level: 'warn',
      kind: 'checks.left-out',
      projectId: p.id,
      alertTitle: 'A check still waits after landing',
      text: `${names} has not run since ${record.sha.slice(0, 12)} landed in ${p.name}, so nothing says that it passes there. Check that a node can take the run and that the queue is not paused.`,
    },
  });
  await checkHistory.planRan(p.id, record, { told: true });
}

/** Nothing else would say so: a change can make its own check hang.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {PlanRecord} record - Whose later run is over
 * @returns {Promise<string[]>} The checks that it left without a result */
async function tellSilent({ services }, p, record) {
  const names = await services.checkHistory.silentChecks(p.id, record);
  if (!names.length) {
    return names;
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
  return names;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {string} branch - Where its queue lands */
async function repair({ services, log }, { id }, branch) {
  try {
    const refused = await services.ci.repairLanded(id, branch);
    if (refused) {
      log.warn({ err: refused }, 'Could not start the repair of a check');
    }
  } catch (error) {
    log.warn({ err: error }, 'Could not repair a left-out check');
  }
}

/** A restart can come between saving a landing and noting it, so the queue's
 * own entries say what landed.
 * @param {Lane} lane - Queue
 * @param {number} now - For a landing without a time
 * @returns {Map<string,number>} Landed commits, with when */
const landedIn = ({ entries }, now) =>
  new Map(
    entries.flatMap(e =>
      e.state === 'landed' && e.candidate
        ? [[e.candidate, e.finishedAt ?? now]]
        : []
    )
  );

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {{fix:boolean}[]} unseen - Checks that failed
 * @returns {Promise<string>} What the alert adds if Vespiary repairs them */
async function promise(ctx, p, unseen) {
  if (!isRepairOn(p) || !unseen.some(({ fix }) => fix)) {
    return '';
  }
  const { pauseOnRedBase } = await policyFor(ctx, p);
  const held = pauseOnRedBase
    ? ' While the target is red, a person approves each landing, also of the repair.'
    : '';
  return ` Vespiary will try to repair it.${held}`;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Queue
 * @param {string} branch - Where it lands */
async function settle(ctx, p, lane, branch) {
  const { jobs, checkHistory, eventsLog } = ctx.services;
  const landed = landedIn(lane, ctx.clock.now());
  const due = await checkHistory.settlePlans(p.id, branch, landed);
  const { wrong, run, read, late } = due;
  for (const { entry, sha, names, unseen } of wrong) {
    const e = lane.entries.find(item => item.id === entry);
    if (e?.plan?.candidate === sha) {
      e.plan.wrong = names;
    }
    if (unseen.length) {
      const failed = unseen.map(
        ({ name, red }) => `${name} failed on ${red.slice(0, 12)}`
      );
      const repairs = await promise(ctx, p, unseen);
      await eventsLog.append('alert', {
        subject: { kind: 'project', id: p.id },
        data: {
          level: 'warn',
          kind: 'checks.left-out',
          projectId: p.id,
          alertTitle: 'A check failed after landing',
          text: `${failed.join(', ')}, but ${sha.slice(0, 12)} was thought not to need ${unseen.length > 1 ? 'them' : 'it'}.${repairs}`,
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
      const landing = { ...lane, at: record.landedAt };
      await countChecks(ctx, landing, [record.sha], [job.id]);
    }
    const silent = await tellSilent(ctx, p, record);
    await checkHistory.planRan(p.id, record, { done: true, silent });
  }
  for (const record of late) {
    await tellWaiting(ctx, p, record);
  }
  // Before the pause: a queue that stopped over a red target needs the repair.
  // `repairLanded` knows that from a person's pause.
  await repair(ctx, p, branch);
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

/** Run on the landed commit what nothing ran, on a node that could lead, so not
 * on one that only does the work.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {PlanRecord} record - Landed, with those checks */
async function runLater(ctx, p, record) {
  const { kv, checkHistory } = ctx.services;
  const nodeAffinity = await laterNode(ctx, p);
  if (!nodeAffinity) {
    return;
  }
  await kv.transaction(async () => {
    const job = await enqueueCheck(
      ctx,
      p,
      { id: record.entry },
      {
        ref: record.sha,
        checks: record.left.map(item => item.run),
        nodeAffinity,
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
    await askToLeaveOut(ctx, p);
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not follow up on left-out checks');
  }
}
