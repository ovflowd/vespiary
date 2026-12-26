import { policyFor as reviewPolicyFor } from '#services/review/policy.mjs';

import { landingRange } from './batch.mjs';
import { needsReconciliation } from './edit-entry.mjs';
import { effortsOf } from './entry-work.mjs';
import { leaseKey } from './lease.mjs';
import {
  policyFor,
  commitRoot,
  comparison,
  projectPage,
  joinsByItself,
} from './policy.mjs';
import { unchanged } from './retry.mjs';
import { readLane } from './state.mjs';
import { summary } from './summary.mjs';

/** @import { DecisionDetail } from '#services/decision-types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Enrollment as QueueEnrollment, Entry as QueueEntry, Lane as QueueLane } from './types.d.ts' */
/**
 * @typedef {QueueEnrollment} Enrollment
 * @typedef {QueueEntry} Entry
 * @typedef {QueueLane} Lane
 */
export { readLane, saveLane, reviewed } from './state.mjs';
export { control, controls } from './control.mjs';

/** What an owner looks at before approving, for the entries that wait for it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @returns {Promise<Map<string,Pick<NonNullable<DecisionDetail['landing']>,'change'|'commits'>>>} Pages and commits by entry */
const changesOf = async (ctx, p, lane) => {
  const asking = lane.entries.filter(e => e.state === 'needs decision');
  if (!asking.length) {
    return new Map();
  }
  const page = await projectPage(ctx, p);

  return new Map(
    asking.map(e => {
      const commits = landingRange(lane, e);

      return [e.id, { commits, change: comparison(page, commits) }];
    })
  );
};
/** @param {ModuleContext} ctx - Daemon */
export async function lanes(ctx) {
  const projects = await ctx.services.projects.list();
  const out = [];
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      continue;
    }
    const policy = await policyFor(ctx, p);
    const review = await reviewPolicyFor(ctx.services.settings, p);
    const automatic =
      joinsByItself(p, policy, review.enabled) &&
      (review.autoQueue || !review.enabled);
    for (const base of policy.enabled ? policy.bases : []) {
      const lane = await readLane(ctx, p, base);
      const lease = await ctx.services.kv.get(
        'merge.leases',
        leaseKey(p.source, base)
      );
      const changes = await changesOf(ctx, p, lane);
      const efforts = await effortsOf(ctx, lane, policy);
      out.push({
        ...lane,
        digest: undefined,
        terms: undefined,
        landingLock:
          lease?.until > ctx.clock.now()
            ? {
                owner: lease.owner,
                started: lease.started,
                heartbeat: lease.heartbeat,
                until: lease.until,
              }
            : undefined,
        entries: summary(lane, ctx.clock.now()).map(e => ({
          ...e,
          unchanged: unchanged(e, policy),
          ...changes.get(e.id),
          ...efforts.get(e.id),
        })),
        approvalHours: policy.approvalHours,
        approvalMode: policy.approvalMode,
        commitRoot: commitRoot(p.source),
        // Approved work only joins the first branch by itself.
        automatic:
          base === policy.bases[0] ? (lane.automatic ?? automatic) : undefined,
        requireSignature: policy.requireSignature,
        checks: policy.checks,
      });
    }
  }
  return out;
}
/** @param {Lane} lane - Current queue */
export function nextEntry(lane) {
  if (lane.paused || lane.entries.some(needsReconciliation)) {
    return;
  }
  return (
    lane.entries.find(
      e =>
        !e.stackedOn &&
        [
          'checking',
          'rebasing',
          'landing',
          'approved',
          'needs decision',
        ].includes(e.state)
    ) ??
    lane.entries.find(
      e =>
        !e.stackedOn &&
        e.state === 'waiting' &&
        e.depends.every(id =>
          lane.entries.some(
            d =>
              d.id === id && ['landed', 'landed-equivalent'].includes(d.state)
          )
        )
    )
  );
}
