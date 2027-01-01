/** @import { Job } from '#services/types.d.ts' */
import { conflict, hasErrorCode } from '#core/errors.mjs';
import { standsOnNote } from '#services/queue/stand-in.mjs';
import { isIssueWork } from '#services/tasks/words.mjs';
import { branchWarning } from '#services/work-base.mjs';

import { contributors, ownPart } from '../contributors.mjs';
import { turnedDownBy } from './approvals.mjs';
import { commitKey, reviewKey } from './declined.mjs';
import { candidateGrantReason, carried } from './grant-cover.mjs';
import { digest } from './policy.mjs';
import {
  standsOn,
  unapprovedBelow,
  unreachedStart,
} from './range-approval.mjs';
import { origins } from './repair-origin.mjs';
import { group } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './types.d.ts' */
/** @import { Policy } from './grant-cover.mjs' */

/** @param {Entry} entry - Reviewed work
 * @returns {boolean} Whether the grant command can include this row */
export const canInclude = entry =>
  ['Waiting', 'Landing'].includes(group(entry)) && !entry.approved;

/** @param {Lane} lane - Current queue
 * @returns {Entry[]} Active work that still awaits personal approval */
export const waitingReviews = lane => lane.entries.filter(canInclude);

/** The lease notes which satellites ran a job. A job that is gone proves nothing.
 * @param {ModuleContext['services']['jobs']} jobs - Jobs
 * @param {Entry} entry - Repaired work
 * @returns {Promise<boolean>} Whether one ran a part of the repair */
async function ranOnSatellite(jobs, { integration, repair }) {
  if (!repair || repair.onSatellite) {
    return Boolean(repair);
  }
  const writers = repair.attempts.map(attempt => attempt.id);
  for (const id of [integration, repair.review, ...writers]) {
    if (!id) {
      continue;
    }
    try {
      const job = await jobs.get(id);
      if (job.metadata.ranOn) {
        return true;
      }
    } catch (error) {
      if (!hasErrorCode(error, 'E_NOT_FOUND')) {
        throw error;
      }
      return true;
    }
  }
  return false;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<string|undefined>} A job whose work has not landed, below
 * it or below what lands with it */
const jobBelow = async (ctx, lane, entry) => {
  for (const part of [entry, ...carried(lane, entry)]) {
    const below = await standsOn(ctx, lane, part.review);
    if (below) {
      return below.job;
    }
  }
};

/** A check repair starts on the target, so the start of the work it repairs
 * counts too.
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {string|undefined} A start that the target lacks */
const lackingStart = (lane, entry) =>
  [entry, ...origins(lane, entry)].flatMap(
    part => part.startCheck?.lacking ?? []
  )[0];

/** The displayed warning can be redacted. Compare its version, branch identities
 * and the job below independently of the text stored for a person. A request a
 * job filed itself names none of them, so the queue replaces it.
 * @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<{warning?:string,marker?:{version:number,branches:string}}>}
 * What the request warns about, and the identity of that */
export async function landingWarning(ctx, lane, entry) {
  const project = await ctx.services.projects.get(lane.project);
  const bases = await ctx.services.jobs.workBases(project, [entry.id]);
  const source = bases.get(entry.id);
  const branch = branchWarning(source, lane.base);
  const below = await jobBelow(ctx, lane, entry);
  // Whoever approves has to know that the rest does not land.
  const start = below ? undefined : lackingStart(lane, entry);
  // Without either, the identity stays that of earlier releases.
  const facts = [source, lane.base, ...[below, start].filter(Boolean)];
  const marker =
    branch || below || start
      ? { version: 1, branches: digest(JSON.stringify(facts)) }
      : undefined;
  const note = below && standsOnNote(below);
  const partial =
    start &&
    `Only what follows commit \`${start.slice(0, 12)}\` lands, and ${lane.base} lacks changes of that commit.`;
  const warning = [branch, note, partial].filter(Boolean).join(' ');
  return { warning, marker };
}

/** @param {Job|undefined|null} latest - Newest review of the work
 * @param {{review?:string}} part - Work a grant would rely on
 * @returns {string} Why its review cannot stand on its own */
function heldReason(latest, part) {
  if (latest?.metadata.verdict === 'CHANGES REQUESTED') {
    return 'A later review asked for changes.';
  }
  if (latest && latest.id !== part.review) {
    return 'A newer review superseded this approval.';
  }
  if (latest?.metadata.ownWork) {
    return 'The node that wrote the work also reviewed it.';
  }
  return latest?.metadata.byHand
    ? 'Somebody queued or changed its review by hand.'
    : 'Review history requires individual approval.';
}

/** Work that a combined range takes in starts inside it. The work that a check
 * repair repairs is looked at too.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} project - Repository
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Tested candidate
 * @returns {Promise<string|undefined>} Why less than its review read could
 * land */
async function startReason(ctx, project, lane, entry) {
  for (const part of [entry, ...origins(lane, entry)]) {
    const { id, candidate, reviewedBase, startCheck } = part;
    // Nothing lands without a range.
    if (!candidate || !reviewedBase) {
      continue;
    }
    // Also what a release before this one built.
    if (!startCheck || startCheck.from !== reviewedBase) {
      return `Where the review of ${id} started was not compared with ${lane.base}.`;
    }
    const { lacking } = startCheck;
    const open = await unreachedStart(ctx, project, lane, lacking);
    if (open) {
      const why = open.queued
        ? `is in the queue and still missing from ${lane.base}`
        : `${lane.base} lacks and no approved work reaches`;
      return `A review started at commit \`${open.commit.slice(0, 12)}\`, which ${why}, so less than the review read could land.`;
    }
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Work whose reviews a grant would rely on
 * @param {boolean} [orchestrator] - Whether the orchestrator's approval would.
 * For the entry itself it accepts fix rounds its own loop got past
 * @returns {Promise<{warning?:string,reason?:string}|undefined>} Why the work
 * needs a person: the branch it was built for, the issue it is for, or its
 * review history */
export async function reviewDecisionReason(ctx, lane, entry, orchestrator) {
  const { jobs, projects } = ctx.services;
  const project = await projects.get(lane.project);
  const parts = new Set([entry, ...carried(lane, entry)]);
  for (const part of parts) {
    const bases = await jobs.workBases(project, [part.id]);
    const warning = branchWarning(bases.get(part.id), lane.base);
    if (warning) {
      return { warning };
    }
    // A job can be added to a task from an issue after it was queued.
    const outside = await isIssueWork(jobs, part.id);
    if (outside) {
      part.issueTask = true;
      return {
        reason: 'This work is for an issue that anybody may have written.',
      };
    }
    const onSatellite = await ranOnSatellite(jobs, part);
    if (onSatellite) {
      return { reason: 'A satellite took part in repairing this work.' };
    }
    const independent = await jobs.independentReview(
      part,
      orchestrator && part === entry
    );
    if (!independent) {
      const latest = await jobs.latestReview(part.id);
      return { reason: heldReason(latest, part) };
    }
    const below = await unapprovedBelow(ctx, project, lane, part.review);
    if (below) {
      return { reason: standsOnNote(below) };
    }
    for (const origin of origins(lane, part)) {
      parts.add(origin);
    }
  }
  const reason = await startReason(ctx, project, lane, entry);
  return reason ? { reason } : undefined;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {string} actor - Owner viewing or granting coverage
 * @param {Policy} policy - Current landing policy
 * @returns {Promise<{id:string,key:string,reason?:string}[]>} Waiting review choices */
export async function grantReviews(ctx, lane, actor, policy) {
  const items = [];
  for (const entry of waitingReviews(lane)) {
    const reason = await waitingReason(ctx, lane, entry, { actor, policy });
    items.push({ id: entry.id, key: reviewKey(entry), reason });
  }
  return items;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - Waiting work
 * @param {{actor:string,policy:Policy}} grant - Owner and current landing policy
 * @returns {Promise<string|undefined>} Why the work is outside this grant */
async function waitingReason(ctx, lane, entry, { actor, policy }) {
  const found = await reviewDecisionReason(ctx, lane, entry);
  if (found) {
    return found.warning ?? found.reason;
  }
  // A grant must cover each carried review separately. Replaced entries
  // cannot be selected as waiting work, even if they were reviewed independently.
  if (carried(lane, entry).length) {
    return 'This work carries an earlier review that cannot be included. Approve this landing separately.';
  }
  const { jobs } = ctx.services;
  const people = await (entry.people ?? contributors(ctx, lane, entry));
  const own = ownPart({ ...entry, people }, actor);
  if (own) {
    return `${own}.`;
  }
  try {
    const job = await jobs.get(entry.id);
    const latest = await jobs.latestRound(job);
    if (job.id !== latest.id || entry.supersededBy) {
      return 'A newer round superseded this work.';
    }
  } catch (error) {
    if (!hasErrorCode(error, 'E_NOT_FOUND')) {
      throw error;
    }
    return 'The reviewed work is unavailable.';
  }
  const individual = candidateGrantReason(lane, entry, policy);
  if (individual) {
    return individual;
  }
  const { all } = await turnedDownBy(ctx, lane, entry);
  return all.length
    ? 'A request to land this work was answered without approving it.'
    : undefined;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {Policy} policy - Saved rules
 * @param {{actor:string,includeWaiting:boolean,reviewKeys?:string[]}} choice - Confirmed selection
 * @returns {Promise<Pick<NonNullable<Lane['grant']>, 'covered'|'excluded'|'excludedCommits'> | undefined>} Coverage for the exact earlier reviews */
export async function grantCoverage(
  ctx,
  lane,
  policy,
  { actor, includeWaiting, reviewKeys }
) {
  // What an owner left out stays out of the next grant, unless ticked then.
  const before = lane.grant?.excludedCommits ?? [];
  if (!includeWaiting) {
    if (reviewKeys) {
      throw conflict(
        'Select Include waiting work to authorize earlier reviews'
      );
    }
    return before.length ? { excludedCommits: before } : undefined;
  }
  const earlier = await grantReviews(ctx, lane, actor, policy);
  const eligible = new Set(
    earlier.filter(item => !item.reason).map(item => item.key)
  );
  const covered = new Set(reviewKeys ?? eligible);
  if ([...covered].some(key => !eligible.has(key))) {
    throw conflict(
      'Waiting reviews changed. Refresh the queue and select them again'
    );
  }
  // An unticked review can share the grant's timestamp.
  const unticked = earlier.filter(item => !covered.has(item.key));
  // Work that could not be ticked was not left out by choice.
  const ids = new Set(
    unticked.filter(item => !item.reason).map(item => item.id)
  );
  const ticked = new Set(
    lane.entries.filter(entry => covered.has(reviewKey(entry))).map(commitKey)
  );
  const excludedCommits = new Set([
    ...before.filter(key => !ticked.has(key)),
    ...lane.entries.filter(entry => ids.has(entry.id)).map(commitKey),
  ]);
  return {
    covered: [...covered].toSorted(),
    excluded: unticked.map(item => item.key).toSorted(),
    excludedCommits: [...excludedCommits].toSorted(),
  };
}
