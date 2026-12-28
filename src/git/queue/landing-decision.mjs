import { conflict, forbidden, hasErrorCode } from '#core/errors.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';
import { branchWarning } from '#services/work-base.mjs';

import { NoRequiredChecks } from '../required-ci.mjs';
import {
  batchBinding,
  landingRange,
  landingUnits,
  leaderOf,
} from './batch.mjs';
import { MERGE_QUEUE_ACTOR } from './constants.mjs';
import { landingRight } from './landing-approval.mjs';
import { comparison, digest, policyFor, projectPage } from './policy.mjs';
import {
  approver,
  ciReady,
  holdGranted,
  waitedLong,
  waitsForChecks,
} from './standing-grant.mjs';
import { readLane, saveLane } from './state.mjs';

/** @import { DecisionInput, DecisionOrigin } from '#services/decision-types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval, Project } from '#services/types.d.ts' */
/** @import { Entry, Lane, QueuePosition } from './types.d.ts' */

const LAND = 'Land tested commit';

/** @param {Lane} lane - Current settings and target
 * @param {Entry} entry - Tested candidate
 * @returns {string}
 * A digest tied to the reviewed and tested candidate and its batch.
 */
const binding = (lane, entry) =>
  digest(
    JSON.stringify([
      lane.terms,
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
  let approval = await approvalFor(ctx, lane, entry, key);
  let by = authorizedBy(approval, key);
  if (by) {
    const { denied } = await landingRight(ctx, lane, entry, by);
    if (denied) {
      // Waiting on an answer that no longer counts would never end.
      by = null;
      delete entry.decisionRef;
      approval = await approvalFor(ctx, lane, entry, key);
    }
  }
  entry.decisionRef = approval.ref;
  if (by) {
    entry.approved = by;
    entry.approvedBase = entry.base;
    entry.approvedHead = entry.candidate;
  }
};

/** @param {Approval} approval - Decision attached to the candidate
 * @param {string} key - Current candidate binding
 * @returns {string|null} Who chose to land it */
const authorizedBy = (approval, key) => {
  const detail = decisionDetail(approval);
  const choice = detail.options.find(option => option.label === detail.choice);
  if (
    approval.state === 'approved' &&
    choice?.action?.type === 'land' &&
    approval.decidedBy &&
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

/** What only the queue may say about a landing decision. The page to look at
 * comes from the entry and the project, never from the request.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {string} key - Candidate binding
 * @returns {Promise<NonNullable<DecisionOrigin['landing']>>} Trusted facts */
const landingFacts = async (ctx, lane, entry, key) => {
  const project = await ctx.services.projects.get(lane.project);
  const page = await projectPage(ctx, project);
  const commits = landingRange(lane, entry);

  return { key, base: lane.base, commits, change: comparison(page, commits) };
};

/** The displayed warning can be redacted. Compare its version and branch
 * identities independently of the text stored for a person.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<{warning?:string,marker?:{version:number,branches:string}}>} Warning and identity */
async function landingWarning(ctx, lane, entry) {
  const project = await ctx.services.projects.get(lane.project);
  const bases = await ctx.services.jobs.workBases(project, [entry.id]);
  const source = bases.get(entry.id);
  const warning = branchWarning(source, lane.base);
  const marker = warning
    ? { version: 1, branches: digest(JSON.stringify([source, lane.base])) }
    : undefined;
  return { warning, marker };
}

/** @param {Approval} approval - Stored request
 * @param {Awaited<ReturnType<typeof landingWarning>>} current - Current warning
 * @returns {boolean} Whether the pending request needs replacement */
function outdated(approval, { marker }) {
  const previous = decisionDetail(approval).landing;
  return (
    approval.state === 'pending' &&
    (previous?.change === undefined ||
      previous.branchWarning?.version !== marker?.version ||
      previous.branchWarning?.branches !== marker?.branches)
  );
}

/** The stored decision, or a new one if nobody answered it in time. One that
 * waits since before decisions named the page of the change is asked again.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {string} key - Candidate binding
 * @returns {Promise<Approval>}
 * The decision for the currently tested head and base.
 */
const approvalFor = async (ctx, lane, entry, key) => {
  const current = await landingWarning(ctx, lane, entry);
  const { warning, marker } = current;
  if (entry.decisionRef) {
    const { approvals } = ctx.services;
    const stored = await approvals.get(entry.decisionRef);
    if (outdated(stored, current)) {
      await approvals.cancel(stored.id, MERGE_QUEUE_ACTOR);
    } else if (stored.state !== 'expired') {
      return stored;
    }
  }
  const landing = await landingFacts(ctx, lane, entry, key);
  const waited = waitsForChecks(entry)
    ? ' The standing approval waits for required checks that have not passed. It still lands this if they pass before anybody answers. Any answer but yes stops it.'
    : '';

  return ctx.services.approvals.createDecision(
    {
      title: `Land reviewed work on ${lane.name}/${lane.base}`.slice(0, 200),
      context: `${warning ? `${warning} ` : ''}Land tested commit \`${entry.candidate}\` on base \`${entry.base}\`.${together(lane, entry)}${waited} The merge queue revalidates the candidate, review, checks and remote branch before landing.`,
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
      landing: { ...landing, quoted: false, branchWarning: marker },
    }
  );
};

/** @param {ModuleContext} ctx - Daemon
 * @param {string} id - Queued work
 * @param {string} base - Target branch
 * @returns {Promise<Lane|null>} Its queue, unless somebody deleted the work */
const laneOf = async (ctx, id, base) => {
  const { jobs, projects } = ctx.services;
  try {
    const job = await jobs.get(id);
    const project = await projects.get(job.projectId);
    const lane = await readLane(ctx, project, base);

    return lane;
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
    return null;
  }
};

/** The queue entry that a landing decision asks about, as it is now.
 * @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Landing decision
 * @returns {Promise<QueuePosition|undefined>} Nothing if the tested candidate changed */
export const landingWork = async (ctx, approval) => {
  const { landing, options } = decisionDetail(approval);
  const action = options.find(o => o.action?.type === 'land')?.action;
  if (!landing || action?.type !== 'land') {
    return;
  }
  const { workItem } = action;
  const lane = await laneOf(ctx, workItem, landing.base);
  const entry = lane?.entries.find(e => e.id === workItem);
  if (
    lane &&
    entry?.state === 'needs decision' &&
    binding(lane, entry) === landing.key
  ) {
    return { lane, entry };
  }
};

/** @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Visible approval */
const assertOpen = (ctx, approval) => {
  const { landing } = decisionDetail(approval);
  if (
    !landing ||
    approval.state !== 'pending' ||
    approval.expiresAt <= ctx.clock.now()
  ) {
    throw conflict('Landing decision is no longer open');
  }
  if (landing.change === undefined) {
    throw conflict(
      'This request has no link to the change. The merge queue will ask again'
    );
  }
};

/** Validate the candidate before taking the owner's one-use passkey confirmation.
 * Whoever may not land the work may not close the request either, because the
 * others would no longer see it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Visible approval
 * @param {string} choice - Selected label
 * @param {string} actor - Person authorizing landing
 * @returns {Promise<{lands:boolean,alone:boolean}|null>} What they decide about their work, or nothing if this is no landing request
 */
export const checkLandingChoice = async (ctx, approval, choice, actor) => {
  const detail = decisionDetail(approval);
  const type = detail.options.find(({ label }) => label === choice)?.action
    ?.type;
  const lands = type === 'land';
  if (lands) {
    assertOpen(ctx, approval);
  } else if (!detail.landing || type === 'request_clarification') {
    return null;
  }
  const work = await landingWork(ctx, approval);
  if (!work) {
    if (lands) {
      throw conflict('Tested candidate changed');
    }
    return null;
  }
  const { lane, entry } = work;
  const { denied, own, alone } = await landingRight(ctx, lane, entry, actor);
  if (denied && (lands || own)) {
    throw forbidden(denied);
  }
  return { lands, alone: Boolean(alone) };
};

/** Dismissing a landing request closes it for everybody, so whoever may not
 * land their own work may not dismiss the request about it either.
 * @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Visible approval
 * @param {string} actor - Who dismisses it */
export const assertMayDismissLanding = async (ctx, approval, actor) => {
  if (!isDecision(approval) || !decisionDetail(approval).landing) {
    return;
  }
  const work = await landingWork(ctx, approval);
  if (!work) {
    return;
  }
  const { denied, own } = await landingRight(ctx, work.lane, work.entry, actor);
  if (denied && own) {
    throw forbidden(denied);
  }
};

/** A batch can yield its place while any member waits. Consume fresh
 * answers and renew expired requests before skipping it.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Leased queue
 * @param {Entry} leader - Single entry or batch leader
 * @returns {Promise<boolean>} Whether only a person can advance this work */
export async function waitingForPerson(ctx, lane, leader) {
  let waiting = false;
  for (const entry of landingUnits(lane, leader)) {
    if (entry.state !== 'needs decision' || entry.approved) {
      continue;
    }
    if (!entry.decisionRef) {
      return false;
    }
    const answer = await ctx.services.approvals.get(entry.decisionRef);
    const current = await landingWarning(ctx, lane, entry);
    if (
      answer.state === 'expired' ||
      outdated(answer, current) ||
      authorizedBy(answer, binding(lane, entry))
    ) {
      return false;
    }
    waiting = true;
  }
  return waiting;
}

/** File a decision and attach any landing proposal to its tested candidate.
 * @param {ModuleContext} ctx - Daemon
 * @param {DecisionInput} input - Decision options
 * @param {DecisionOrigin} origin - Requester identity
 * @returns {Promise<Approval>}
 * The persisted approval or decision for the applicable candidate.
 */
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
        const by = authorizedBy(previous, key);
        if (by) {
          const { denied } = await landingRight(ctx, lane, entry, by);
          if (!denied) {
            throw conflict(
              'This tested candidate is already authorized for landing'
            );
          }
        }
      }

      const landing = await landingFacts(ctx, lane, entry, key);
      const approval = await ctx.services.approvals.createDecision(input, {
        ...origin,
        key: `land:${key}`,
        landing: { ...landing, quoted: true },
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
 * @param {QueuePosition & {held?:boolean}} work - Checked queue candidate, and whether a standing approval waits for required checks
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue policy */
export const requestLanding = async (ctx, { lane, entry, held }, policy) => {
  const now = ctx.clock.now();
  // While the standing approval waits, an open request can still be answered,
  // and one is filed once the wait is long.
  const asks = held && (entry.decisionRef || waitedLong(entry, now));
  if (
    entry.state !== 'needs decision' ||
    (!asks && approver(lane, entry, now, policy))
  ) {
    return;
  }
  await landingDecision(ctx, lane, entry);
};

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {QueuePosition} work - Checked entry
 * @param {Awaited<ReturnType<typeof policyFor>>} policy - Queue policy
 * @returns {Promise<string|undefined>} Who authorizes a single entry once CI allows it */
export async function readyApprover(ctx, p, work, policy) {
  const { lane, entry } = work;
  const held = await holdGranted(ctx, p, work, policy);
  if (policy.waitForRequiredCI) {
    try {
      const ready = await ciReady(ctx, p, lane, entry);
      if (!ready) {
        entry.state = 'checking';
        return;
      }
    } catch (error) {
      // A refused standing approval can fall back to a person. Mandatory
      // checks still apply before landing with that person's approval.
      if (
        !(error instanceof NoRequiredChecks) ||
        entry.approved ||
        !entry.unproven ||
        entry.unproven !== entry.candidate
      ) {
        throw error;
      }
      await landingDecision(ctx, lane, entry);
      return;
    }
  }
  await requestLanding(ctx, { ...work, held }, policy);
  return held ? undefined : approver(lane, entry, ctx.clock.now(), policy);
}
