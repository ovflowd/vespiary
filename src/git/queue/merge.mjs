/** @import { Work, Tries } from './entry-work.mjs' */
/** @import { Repair } from './types.d.ts' */
/** @import { LandingChange } from '#services/decision-types.d.ts' */
/** @import { Batch } from './batch.mjs' */
/** @import { Gate } from './gate-repair.mjs' */
/** @import { Coverage } from './containment.mjs' */

import { policyFor as reviewPolicyFor } from '#services/review/policy.mjs';
import { branchWarning } from '#services/work-base.mjs';

import { landingRange } from './batch.mjs';
import { isAside, needsReconciliation } from './edit-entry.mjs';
import { asRepairing, effortsOf } from './entry-work.mjs';
import { grantEnd } from './grant-basis.mjs';
import { grantReason } from './grant-cover.mjs';
import { headStatus } from './head.mjs';
import { endGrant } from './landing-approval.mjs';
import { leaseKey } from './lease.mjs';
import { switchedOn } from './orchestrator-approval.mjs';
import {
  policyFor,
  laneBases,
  commitRoot,
  comparison,
  joinsByItself,
  projectPage,
} from './policy.mjs';
import { unchanged } from './retry.mjs';
import { grantReview, grantScope } from './standing-grant.mjs';
import { laneWithPolicy } from './state.mjs';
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

/** Show only the public fields of a live landing lease.
 * @param {{owner:string,started:number,heartbeat:number,until:number}|undefined} lease - Stored lease
 * @param {number} now - Current time
 * @returns {{owner:string,started:number,heartbeat:number,until:number}|undefined} Lock details */
function landingLock(lease, now) {
  if (lease && lease.until > now) {
    const { owner, started, heartbeat, until } = lease;
    return { owner, started, heartbeat, until };
  }
}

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
/** @param {Lane & {orchestratorApproves:boolean}} lane - Current queue after validating its grant
 * @param {Entry} entry - Reviewed work
 * @param {number} now - Server time
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Saved queue rules
 * @returns {{grantReview?: 'covered' | 'waiting', grantReason?: string}} Review coverage and reasons for a personal decision */
function reviewFields(lane, entry, now, policy) {
  // Without a grant, one that the orchestrator stands in for asks for nothing.
  const wanted = lane.grant || !lane.orchestratorApproves;
  return {
    grantReview: grantReview(entry, lane.grant, now, policy.approvalMode),
    grantReason:
      wanted &&
      policy.approvalMode !== 'per-entry' &&
      entry.state === 'needs decision' &&
      !entry.approved
        ? grantReason(lane, entry, now, policy)
        : undefined,
  };
}

/**
 * @param {ModuleContext} ctx - Daemon
 * @returns {Promise<{ front?:{id:string,text:string}; digest: undefined; terms: undefined; landingLock: ReturnType<typeof landingLock>; entries: { branchWarning?:string; grantReason?:string; grantReview?: 'covered' | 'waiting'; work?: Work; tries?: Tries; change?: LandingChange | null; commits?: { base?: string; head?: string; }; unchanged: boolean; category: string; batchWith: string[]; status: string; queuedBehind: number; reason?: string; id: string; head: string; reviewedAt: number; review: string; priority: number; depends: string[]; state: string; base?: string; integration?: string; baseline?: string[]; checks?: string[]; candidate?: string; observedBase?: string; branch?: string; checkedHead?: string; checkedBase?: string; results?: string[]; author?: string; inFlight?: string; requester?: string; people?: string[]; approved?: string; approvedBase?: string; approvedHead?: string; actor?: string; decisionRef?: string; retries?: number; fix?: string; sourceBranch?: string; reviewedBase?: string; inspected?: string; settled?: string; rebases?: number; started?: number; transportRetries?: number; credentials?: number; retryAt?: number; attempt?: number; limit?: number; account?: string; alerted?: boolean | string; cause?: string; series?: string; supersededBy?: string; history?: string[]; direct?: boolean; stackedOn?: string; repair?: Repair; range?: { bases: string[]; base?: string; }; unverified?: string; netRange?: boolean; reworked?: boolean; deferred?: string; repairs?: string[]; batch?: Batch; leader?: string; solo?: boolean; unproven?: string; checksWait?: { candidate: string; since: number; }; gate?: Gate; comparedAt?: number; overlap?: Coverage; needsPerson?: boolean; failedAt?: number; leftAt?: number; finishedAt?: number; }[]; scope:string; waitingScope:string; approvalHours: number; approvalMode: 'per-entry' | 'standing' | 'automatic'; requiredChecks?: string[]; commitRoot: string | null; automatic: boolean | undefined; orchestratorApproves: boolean; requireSignature: boolean; allowBaselineFailures: boolean; pauseOnRedBase: boolean; checks: string[][]; project: string; name: string; base: string; key: string; paused: boolean; pauseReason?: string; grant?: Lane['grant']; grantEnded?: Lane['grantEnded']; }[]>}
 * The active queues discovered for the available projects.
 */
export async function lanes(ctx) {
  const projects = await ctx.services.projects.list();
  const out = [];
  for (const p of projects) {
    if (p.sourceKind !== 'git' || !p.pushBranches) {
      continue;
    }
    const defaults = await policyFor(ctx, p);
    const review = await reviewPolicyFor(ctx.services.settings, p);
    const automatic =
      joinsByItself(p, defaults, review.enabled) &&
      (review.autoQueue || !review.enabled);
    for (const base of defaults.enabled ? laneBases(defaults) : []) {
      const { lane, policy, basis } = await laneWithPolicy(ctx, p, base);
      await endGrant(ctx, lane);
      const lease = await ctx.services.kv.get(
        'merge.leases',
        leaseKey(p.source, base)
      );
      const ids = lane.entries.map(e => e.id);
      const bases = await ctx.services.jobs.workBases(p, ids);
      const changes = await changesOf(ctx, p, lane);
      const efforts = await effortsOf(ctx, lane, policy);
      const now = ctx.clock.now();
      const orchestratorApproves = await switchedOn(ctx, lane);
      out.push({
        ...lane,
        waitingCheck: undefined,
        front: headStatus(lane, nextEntry(lane), efforts, now),
        orchestratorApproves,
        grantEnded: grantEnd(lane, basis, now),
        digest: undefined,
        terms: undefined,
        landingLock: landingLock(lease, now),
        entries: summary(lane, now).map(e => ({
          ...e,
          branchWarning: branchWarning(bases.get(e.id), base),
          ...reviewFields({ ...lane, orchestratorApproves }, e, now, policy),
          unchanged: unchanged(e, policy),
          ...changes.get(e.id),
          ...efforts.get(e.id),
          ...asRepairing(e, efforts.get(e.id)),
        })),
        scope: grantScope(lane, false),
        waitingScope: grantScope(lane, true),
        requiredChecks: policy.requiredChecks,
        approvalHours: policy.approvalHours,
        approvalMode: policy.approvalMode,
        commitRoot: commitRoot(p.source),
        automatic: lane.automatic ?? automatic,
        requireSignature: policy.requireSignature,
        checks: policy.checks,
        allowBaselineFailures: policy.allowBaselineFailures,
        pauseOnRedBase: policy.pauseOnRedBase,
      });
    }
  }
  return out;
}
/** The states of work that the queue has started on. */
const working = new Set([
  'checking',
  'rebasing',
  'landing',
  'approved',
  'needs decision',
]);

/**
 * @param {Lane} lane - Current queue
 * @param {Set<string>} [waiting] - Work passed over because a check never reported
 * @returns {QueueEntry | undefined}
 * The eligible queue entry, or undefined when the lane has no available work.
 */
export function nextEntry(lane, waiting = new Set()) {
  if (lane.paused || lane.entries.some(needsReconciliation)) {
    return;
  }
  // Repaired work counts only on the target it was made for, so approved work
  // that stood aside does not land past it.
  const repaired = lane.entries.filter(
    e => e.repair && !isAside(e) && working.has(e.state)
  );
  /** @param {QueueEntry} e - Work that stood aside
   * @returns {boolean} Whether it lets repaired work go first */
  const held = e =>
    repaired.some(other => other !== e && (!other.aside || !e.repair));

  return (
    lane.entries.find(e => e.inFlight) ??
    lane.entries.find(e => !e.stackedOn && e.state === 'landing') ??
    lane.entries.find(
      e =>
        !waiting.has(e.id) &&
        !e.stackedOn &&
        !isAside(e) &&
        !(e.aside && held(e)) &&
        working.has(e.state)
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
