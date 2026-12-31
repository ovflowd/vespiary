import { conflict, forbidden, hasErrorCode } from '#core/errors.mjs';
import { isDecision } from '#services/decision-input.mjs';
import { decisionDetail } from '#services/decisions.mjs';

import { landingRight, mayApprove, settle } from './approvals.mjs';
import { batchBinding, batchNotice, landingRange } from './batch.mjs';
import { checkedBases, checksAgain } from './carried-approvals.mjs';
import { waitedFor } from './check-reports.mjs';
import { MERGE_QUEUE_ACTOR } from './constants.mjs';
import { addApproval, boundTo } from './entry-approvals.mjs';
import { before, withWarning } from './grant-cover.mjs';
import { landingWarning } from './grant-reviews.mjs';
import { choseLanding } from './landing-approval.mjs';
import { keptFrom } from './orchestrator-approval.mjs';
import { leftOut } from './planned-checks.mjs';
import {
  comparison,
  digest,
  laneBases,
  policyFor,
  projectPage,
} from './policy.mjs';
import { waitedLong } from './standing-grant.mjs';
import { readLane, saveLane } from './state.mjs';
import { approver } from './tally.mjs';

/** @import { DecisionInput, DecisionOrigin } from '#services/decision-types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */
/** @import { Entry, Lane, QueuePosition } from './types.d.ts' */

const LAND = 'Land tested commit';
/** The passkey that confirmed an answer, by approval id. */
const PASSKEYS = 'landing.passkey';

/** @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Request about to be answered
 * @param {{by:string,passkey?:string|null}} given - Who answers, and with what */
export const notePasskey = async (ctx, approval, { by, passkey }) => {
  // Two people can answer one request at once: the one who loses the race
  // must not replace the other's.
  await ctx.services.kv.set(PASSKEYS, `${approval.id}:${by}`, { passkey });
};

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

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {{approval:Approval,by:string}} answer - Who said land it
 * @returns {Promise<boolean>} Whether their answer counts and allows the landing */
const takeAnswer = async (ctx, lane, entry, { approval, by }) => {
  const { denied } = await landingRight(ctx, lane, entry, by);
  if (denied) {
    return false;
  }
  const noted = await ctx.services.kv.get(PASSKEYS, `${approval.id}:${by}`);
  // Without one, nothing could ever take the approval back.
  if (!noted?.passkey) {
    return false;
  }
  addApproval(entry, {
    by,
    at: Number(approval.decidedAt),
    passkey: noted.passkey,
    commitOnly: decisionDetail(approval).landing?.commitOnly ?? true,
    ...boundTo(lane, entry),
  });
  const project = await ctx.services.projects.get(lane.project);
  const policy = await policyFor(ctx, project);
  const who = await approver(ctx, lane, entry, policy);
  return Boolean(who);
};

/** @param {Entry} entry - Tested candidate
 * @returns {boolean} Whether enough people approved exactly this base and candidate */
const byPerson = ({ approved, approvedBase, approvedHead, base, candidate }) =>
  Boolean(approved && approvedBase === base && approvedHead === candidate);

/** Open the approval and consume a selected option for this tested candidate.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Locked lane snapshot
 * @param {Entry} entry - Checked candidate
 */
export const landingDecision = async (ctx, lane, entry) => {
  if (
    !entry.candidate ||
    !entry.base ||
    entry.state !== 'needs decision' ||
    byPerson(entry)
  ) {
    return;
  }
  const key = binding(lane, entry);
  let approval = await approvalFor(ctx, lane, entry, key);
  const by = authorizedBy(approval, key);
  if (by) {
    const counts = await takeAnswer(ctx, lane, entry, { approval, by });
    // An answer that does not count, or not by itself, asks the next person.
    if (!counts) {
      delete entry.decisionRef;
      approval = await approvalFor(ctx, lane, entry, key);
    }
  }
  entry.decisionRef = approval.ref;
  await settle(ctx, lane, entry);
};

/** @param {Approval} approval - Decision attached to the candidate
 * @param {string} key - Current candidate binding
 * @returns {string|null} Who chose to land it */
const authorizedBy = (approval, key) => {
  const detail = decisionDetail(approval);
  if (
    choseLanding(approval) &&
    approval.decidedBy &&
    detail.landing?.key === key
  ) {
    return approval.decidedBy;
  }
  return null;
};

/** What only the queue may say about a landing decision. The page to look at
 * comes from the entry and the project, never from the request.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @param {{key:string,checked:boolean}} candidate - Its binding, and `checksAgain` of its base
 * @returns {Promise<{landing:NonNullable<DecisionOrigin['landing']>,bound?:string}>} Trusted facts */
const landingFacts = async (ctx, lane, entry, { key, checked }) => {
  const project = await ctx.services.projects.get(lane.project);
  const page = await projectPage(ctx, project);
  const commits = landingRange(lane, entry);

  const bound = boundToCommit(entry, checked);
  const landing = {
    key,
    base: lane.base,
    commits,
    change: comparison(page, commits),
    commitOnly: Boolean(bound),
  };
  return { landing, bound };
};

/** @param {Entry} entry - Tested candidate
 * @param {boolean} checked - Whether work rebuilt on its base is checked again
 * @returns {string|undefined} Why an approval of it does not carry over to a rebuilt commit */
const boundToCommit = (entry, checked) => {
  if (entry.repair) {
    return 'An agent changed this work to make it fit';
  }
  return checked
    ? undefined
    : 'Nothing checks this work again once it is rebuilt';
};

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

/** @param {Approval} approval - Stored request
 * @returns {boolean} Whether nobody can answer it any more and nobody closed it. The queue replaces a request before it saves the entry, which can fail */
const isGone = ({ state, decidedBy }) =>
  state === 'expired' ||
  (state === 'cancelled' && decidedBy === MERGE_QUEUE_ACTOR.by);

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
    } else if (!isGone(stored)) {
      return stored;
    }
  }
  const checked = await checksAgain(ctx, lane, entry);
  const facts = { key, checked };
  const { landing, bound } = await landingFacts(ctx, lane, entry, facts);
  const why = await keptFrom(ctx, lane, entry);

  const scope = bound
    ? `${bound}, so the approval is for this commit only.`
    : 'The approval is for the reviewed change: if the target moves first, the queue builds it again and runs the checks again.';

  return ctx.services.approvals.createDecision(
    {
      title: `Land reviewed work on ${lane.name}/${lane.base}`.slice(0, 200),
      context: `${before(warning, entry, why)}Land tested commit \`${entry.candidate}\` on base \`${entry.base}\`.${batchNotice(lane, entry)}${leftOut(entry)}${waitedFor(entry)} ${scope} The merge queue revalidates the candidate, review, checks and remote branch before landing.`,
      options: [
        {
          label: LAND,
          consequence: bound
            ? 'Authorize this tested candidate only.'
            : 'Authorize this reviewed change.',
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

/** @param {Approval} approval - Any approval
 * @returns {string|undefined} The work a landing decision asks about */
export const landingItem = approval => {
  if (!isDecision(approval)) {
    return;
  }
  const { landing, options } = decisionDetail(approval);
  const action = options.find(o => o.action?.type === 'land')?.action;
  return landing && action?.type === 'land' ? action.workItem : undefined;
};

/** The queue entry that a landing decision asks about, as it is now.
 * @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Landing decision
 * @returns {Promise<QueuePosition|undefined>} Nothing if the tested candidate changed */
export const landingWork = async (ctx, approval) => {
  const { landing } = decisionDetail(approval);
  const workItem = landingItem(approval);
  if (!landing || !workItem) {
    return;
  }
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

/** Validate the candidate before asking for the owner's passkey confirmation.
 * Whoever may not land the work may not close the request either, because the
 * others would no longer see it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Approval} approval - Visible approval
 * @param {string} choice - Selected label
 * @param {string} actor - Person authorizing landing
 * @returns {Promise<{lands:boolean,own:boolean,allowed:boolean}|null>} Whether it lands, whether they had a part in the work and may approve it, or nothing if this is no landing request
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
  const may = lands ? mayApprove : landingRight;
  /** @type {Awaited<ReturnType<typeof mayApprove>>} */
  const { denied, own, already } = await may(ctx, lane, entry, actor);
  if (denied && (lands || own)) {
    throw already ? conflict(denied) : forbidden(denied);
  }
  return { lands, own: Boolean(own), allowed: !denied };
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

/** @param {Lane} lane - Current queue
 * @param {string} id - Queued work
 * @param {string} sha - Candidate the decision names
 * @returns {Entry|undefined} The entry, if exactly that candidate was tested */
const testedEntry = (lane, id, sha) =>
  lane.entries.find(
    e =>
      e.id === id &&
      e.candidate === sha &&
      e.state === 'needs decision' &&
      e.checkedHead === e.candidate &&
      e.checkedBase === e.base
  );

/** File a decision and attach any landing proposal to its tested candidate.
 * The host is asked before the transaction. In it, `saveLane` writes only over
 * the queue as it was read.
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
  const checked = await checkedBases(ctx, project, policy);

  return ctx.services.kv.transaction(async () => {
    for (const base of laneBases(policy)) {
      const old = await readLane(ctx, project, base);
      const lane = structuredClone(old);
      const entry = testedEntry(lane, job.id, action.sha);
      if (!entry) {
        continue;
      }

      const key = binding(lane, entry);
      let by = byPerson(entry) ? entry.approved : null;
      if (!by && entry.decisionRef) {
        const previous = await ctx.services.approvals.get(entry.decisionRef);
        by = authorizedBy(previous, key);
      }
      if (by) {
        const { denied } = await landingRight(ctx, lane, entry, by);
        if (!denied) {
          throw conflict(
            'This tested candidate is already authorized for landing'
          );
        }
      }

      const facts = { key, checked: Boolean(checked.get(base)) };
      const { landing } = await landingFacts(ctx, lane, entry, facts);
      const approval = await ctx.services.approvals.createDecision(
        withWarning(input, entry),
        { ...origin, key: `land:${key}`, landing: { ...landing, quoted: true } }
      );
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
  if (entry.state !== 'needs decision') {
    return;
  }
  // While the standing approval waits, an open request can still be answered,
  // and one is filed once the wait is long.
  const asks = held && (entry.decisionRef || waitedLong(entry, now));
  if (!asks) {
    const who = await approver(ctx, lane, entry, policy);
    if (who) {
      return;
    }
  }
  await landingDecision(ctx, lane, entry);
};
