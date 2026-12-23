import { conflict, forbidden } from '#core/errors.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { batchBinding, leaderOf } from './batch.mjs';
import { approver, ciReady } from './land.mjs';
import { digest, policyFor } from './queue-policy.mjs';
import { readLane, saveLane } from './queue-state.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Approval} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */
/** @import {Project} from '#services/types.d.ts' */
/** @typedef {{lane:Lane,entry:Entry}} QueueWork */

const LAND = 'Land tested commit';

/** @param {Lane} lane - Current policy and target
 * @param {Entry} entry - Tested candidate */
const binding = (lane, entry) =>
  digest(
    JSON.stringify([
      lane.key,
      entry.id,
      entry.base,
      entry.candidate,
      entry.review,
      entry.integration,
      ...batchBinding(lane, entry),
    ])
  );

/** Open the approval and consume a selected option for this tested candidate.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Locked lane snapshot
 * @param {Entry} entry - Checked candidate
 */
export const landingDecision = async (ctx, lane, entry) => {
  if (!entry.candidate || !entry.base || entry.state !== 'needs decision') {
    return;
  }
  const key = binding(lane, entry);
  const approval = await approvalFor(ctx, lane, entry, key);
  entry.decisionRef = approval.ref;
  const by = landingApprover(approval, entry, key);
  if (by) {
    entry.approved = by;
    entry.approvedBase = entry.base;
    entry.approvedHead = entry.candidate;
  }
};

/** @param {Approval} approval - Decision attached to the candidate
 * @param {Entry} entry - Tested candidate
 * @param {string} key - Current candidate binding */
const landingApprover = (approval, entry, key) => {
  const detail = decisionDetail(approval);
  const choice = detail.options.find(option => option.label === detail.choice);
  if (
    approval.state === 'approved' &&
    choice?.action?.type === 'land' &&
    approval.decidedBy &&
    approval.decidedBy !== entry.requester &&
    approval.decidedBy !== entry.author &&
    detail.landing?.key === key
  ) {
    return approval.decidedBy;
  }
  return null;
};

/** @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {string} What else the same push would land */
const together = (lane, entry) => {
  const { batch } = leaderOf(lane, entry);
  return batch && batch.ids.length > 1
    ? ` It lands together with ${batch.ids.filter(id => id !== entry.id).join(', ')}, and only once each of them is approved. The checks ran on \`${batch.passed?.head}\`, which contains all of them.`
    : '';
};

/** The stored decision, or a new one if nobody answered it in time.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {string} key - Candidate binding */
const approvalFor = async (ctx, lane, entry, key) => {
  if (entry.decisionRef) {
    const stored = await ctx.services.approvals.get(entry.decisionRef);
    if (stored.state !== 'expired') {
      return stored;
    }
  }
  return ctx.services.approvals.createDecision(
    {
      title: `Land reviewed work on ${lane.name}/${lane.base}`.slice(0, 200),
      context: `Land tested commit \`${entry.candidate}\` on base \`${entry.base}\`.${together(lane, entry)} The merge queue revalidates the candidate, review, checks and remote branch before landing.`,
      options: [
        {
          label: LAND,
          consequence: 'Authorize this tested candidate only.',
          action: {
            type: 'land',
            workItem: entry.id,
            sha: entry.candidate ?? '',
          },
        },
        {
          label: 'Keep parked',
          consequence:
            'Leave the candidate in the merge queue for a later decision.',
        },
      ],
      work_ref: entry.id,
      default: 'Keep parked',
    },
    {
      by: entry.requester ?? 'merge-queue',
      key: `land:${key}`,
      landing: { key, base: lane.base },
    }
  );
};

/** Validate the candidate before taking the owner's one-use passkey confirmation.
 * @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Visible approval
 * @param {string} choice - Selected label
 * @param {string} actor - Person authorizing landing
 */
export const checkLandingChoice = async (ctx, approval, choice, actor) => {
  const detail = decisionDetail(approval);
  const action = detail.options.find(option => option.label === choice)?.action;
  if (action?.type !== 'land') {
    return false;
  }
  if (
    !detail.landing ||
    approval.state !== 'pending' ||
    approval.expiresAt <= ctx.clock.now()
  ) {
    throw conflict('Landing decision is no longer open');
  }
  const job = await ctx.services.jobs.get(action.workItem);
  const project = await ctx.services.projects.get(job.projectId);
  const lane = await readLane(ctx, project, detail.landing.base);
  const entry = lane.entries.find(e => e.id === job.id);
  if (
    !entry ||
    entry.state !== 'needs decision' ||
    binding(lane, entry) !== detail.landing.key
  ) {
    throw conflict('Tested candidate changed');
  }
  if (actor === entry.requester || actor === entry.author) {
    throw forbidden(
      'Someone other than the requester or author must approve landing'
    );
  }
  return true;
};

/** File a decision and attach any landing proposal to its tested candidate.
 * @param {ModuleContext} ctx - Daemon
 * @param {import('#services/decision-types.d.ts').DecisionInput} input - Decision options
 * @param {import('#services/decision-types.d.ts').DecisionOrigin} origin - Requester identity */
export const fileDecision = async (ctx, input, origin) => {
  const actions = input.options.flatMap(option =>
    option.action?.type === 'land' ? [option.action] : []
  );
  if (!actions.length) {
    return ctx.services.approvals.createDecision(input, origin);
  }
  if (actions.length !== 1 || actions[0].workItem !== input.work_ref) {
    throw conflict('Choose a single tested candidate linked by work_ref');
  }
  const action = actions[0];
  const job = await ctx.services.jobs.get(action.workItem);
  const project = await ctx.services.projects.get(job.projectId);
  const policy = await policyFor(ctx, project);
  return ctx.services.kv.transaction(async () => {
    for (const base of policy.bases) {
      const old = await readLane(ctx, project, base);
      const lane = structuredClone(old);
      const entry = lane.entries.find(
        e =>
          e.id === job.id &&
          e.candidate === action.sha &&
          e.state === 'needs decision' &&
          e.checkedHead === e.candidate &&
          e.checkedBase === e.base
      );
      if (!entry) {
        continue;
      }

      const key = binding(lane, entry);
      if (entry.decisionRef) {
        const previous = await ctx.services.approvals.get(entry.decisionRef);
        if (landingApprover(previous, entry, key)) {
          throw conflict(
            'This tested candidate is already authorized for landing'
          );
        }
      }

      const approval = await ctx.services.approvals.createDecision(input, {
        ...origin,
        key: `land:${key}`,
        landing: { key, base },
      });
      if (entry.decisionRef !== approval.ref) {
        entry.decisionRef = approval.ref;
        await saveLane(ctx, old, lane);
      }
      return approval;
    }
    throw conflict(
      'No tested merge queue candidate matches this work item and SHA'
    );
  });
};

/** Ask for the landing decision once an entry is checked and nobody approved it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Project
 * @param {QueueWork} work - Checked queue candidate
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue policy */
export const requestLanding = async (ctx, p, { lane, entry }, policy) => {
  if (
    entry.state !== 'needs decision' ||
    approver(lane, entry, ctx.clock.now(), policy)
  ) {
    return;
  }
  if (policy.waitForRequiredCI && !entry.decisionRef) {
    const ready = await ciReady(ctx, p, lane, entry);
    if (!ready) {
      return;
    }
  }
  await landingDecision(ctx, lane, entry);
};
