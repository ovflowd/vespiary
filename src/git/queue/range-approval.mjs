import { conflict } from '#core/errors.mjs';
import { gaveNoAnswer, git, gitTry } from '#executor/git.mjs';
import { isContained } from '#executor/landing-rule.mjs';
import { isIssueWork } from '#services/tasks/words.mjs';
import { reviewBase } from '#src/review/contract.mjs';

import { missingOrConflict } from './errors.mjs';
import { policyFor } from './policy.mjs';
import { reviewExpired } from './review-approval.mjs';
import { includesCommit } from './reviewed-range.mjs';
import { currentApproval } from './state.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Project, Job } from '#services/types.d.ts' */
/** @import { Entry, Lane, StartCheck } from './types.d.ts' */
/** @typedef {{base:string,net:boolean,reworked:boolean,parent?:string}} Origin */

/**
 * @param {Lane} lane - Stored queue
 * @param {string} id - Historical entry
 * @returns {Entry | undefined} Last replacement, if every link stays in the series
 */
export function currentReplacement(lane, id) {
  let row = lane.entries.find(item => item.id === id);
  const seen = new Set();
  while (row?.supersededBy) {
    const { state, series, supersededBy } = row;
    if (
      seen.has(row.id) ||
      !['removed', 'superseded'].includes(state) ||
      !series
    ) {
      return;
    }
    seen.add(row.id);
    row = lane.entries.find(item => item.id === supersededBy);
    if (row?.series !== series) {
      return;
    }
  }
  return row;
}

/**
 * Reviews can enroll in a different order from job creation. Follow the
 * recorded links, visiting each id once even if a link closes a cycle.
 * @param {Pick<Lane,'entries'>} lane - Stored queue
 * @param {Entry[]} roots - Entries whose history is needed
 * @param {boolean} [includeRepairs] - Also retain every repair's review chain
 * @returns {Map<string, Entry>} Roots followed by their predecessors
 */
export function replacementHistory(lane, roots, includeRepairs = false) {
  const prior = Map.groupBy(lane.entries, row => row.supersededBy);
  const history = new Map(roots.map(row => [row.id, row]));
  const byId =
    includeRepairs && new Map(lane.entries.map(row => [row.id, row]));
  // Map iteration includes additions. Updating an existing key never revisits it.
  for (const row of history.values()) {
    for (const earlier of prior.get(row.id) ?? []) {
      history.set(earlier.id, earlier);
    }
    if (byId) {
      for (const id of row.gate?.chain ?? []) {
        const origin = byId.get(id);
        if (origin) {
          history.set(id, origin);
        }
      }
    }
  }
  return history;
}

/** @param {Pick<Lane,'entries'>} lane - Stored replacement links
 * @param {Entry} entry - Latest approved work
 * @returns {Entry[]} Prior entries linked to this work, closest first.
 */
export function replaced(lane, entry) {
  const history = replacementHistory(lane, [entry]);
  history.delete(entry.id);
  return [...history.values()];
}

/** Replacing an entry must not revive an approval that expired or was revoked.
 * A check repair also rests on every approval it was built from.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} row - Replaced work
 * @param {Entry[]} rows - All of them
 * @returns {Promise<boolean>} Whether it still counts */
const approvalStands = async (ctx, p, row, rows) => {
  for (const id of row.gate?.chain ?? []) {
    const origin = rows.find(item => item.id === id);
    if (!origin) {
      return false;
    }
    const stands = await approvalStands(ctx, p, origin, rows);
    if (!stands) {
      return false;
    }
  }
  const { staleDays } = await policyFor(ctx, p);
  if (reviewExpired(ctx.clock.now(), row.reviewedAt, staleDays)) {
    return false;
  }
  try {
    const job = await ctx.services.jobs.get(row.id);
    const review = await currentApproval(ctx, p, job);

    return review.id === row.review && job.metadata.commit === row.head;
  } catch (error) {
    if (!missingOrConflict(error)) {
      throw error;
    }
    return false;
  }
};

/**
 * @param {Lane} lane - Current queue
 * @param {Entry} entry - New continuation
 * @param {Origin} origin - Exact parent and reviewed base
 * @returns {{parent:Entry, terminal:Entry} | undefined} Approval and last removal
 */
function removedParent(lane, entry, origin) {
  const parent = lane.entries.find(item => item.id === origin.parent);
  if (
    parent?.state !== 'removed' ||
    parent.gate?.of ||
    !entry.series ||
    parent.series !== entry.series ||
    parent.head !== origin.base
  ) {
    return;
  }
  // Check the exact parent's approval, but redirect only the last
  // removal so intervening replacement links remain auditable.
  const terminal = currentReplacement(lane, parent.id);
  if (terminal?.state === 'removed' && !terminal.gate?.of) {
    return { parent, terminal };
  }
}

/** Extend a review only onto the exact head approved before it. Anything
 * between the two was never reviewed, even if both belong to one series.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Entry} entry - Latest approved work
 * @param {{rows:Entry[],lane?:Lane}} prior - Replaced work and, only during
 * inspection, the queue to link removed predecessors in
 * @returns {Promise<{bases:string[],net:boolean,reworked:boolean,removed:Entry[]}>} Range starts, newest first */
export async function contiguous(ctx, p, entry, prior) {
  const { lane } = prior;
  const rows = [...prior.rows];
  const { jobs } = ctx.services;
  const pending = new Set(rows);
  /** @type {string[]} */
  const bases = [];
  /** @type {Entry[]} */
  const removed = [];
  let net = false;
  let reworked = false;
  /** @type {Entry|undefined} */
  let row = entry;
  while (row) {
    /** @type {Job|null} */
    const job = await jobs.get(row.id).catch(() => null);
    /** @type {Origin|undefined} */
    let origin;
    if (job) {
      origin = await originalBase(ctx, job);
    }
    if (!origin) {
      return { bases: [], removed: [], net: false, reworked: false };
    }
    const { base } = origin;
    bases.push(base);
    net ||= origin.net;
    reworked ||= origin.reworked;
    row = [...pending].find(item => item.head === base);
    // Removal stops that entry landing on its own. Only a continuation
    // of its exact head can use its review. Keep the link for standing
    // grants and the independent approval check before the push.
    let terminal;
    if (!row && lane && origin.parent) {
      const match = removedParent(lane, entry, origin);
      if (match && !rows.includes(match.parent)) {
        row = match.parent;
        terminal = match.terminal;
        rows.push(row);
        for (const earlier of replaced(lane, row)) {
          rows.push(earlier);
          pending.add(earlier);
        }
      }
    }
    if (row) {
      pending.delete(row);
      const stands = await approvalStands(ctx, p, row, rows);
      if (!stands) {
        break;
      }
      if (terminal) {
        removed.push(terminal);
      }
    }
  }
  return { bases, net, reworked, removed };
}

/** The record that stood in for a target the host lacks (`reviewStandIn`),
 * unless the queue landed that work since.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Current queue
 * @param {string} review - Approving review
 * @returns {Promise<{job:string,commit:string}|undefined>} The work below it */
export async function standsOn(ctx, lane, review) {
  let job;
  try {
    job = await ctx.services.jobs.get(review);
  } catch (error) {
    if (!missingOrConflict(error)) {
      throw error;
    }
    return;
  }
  const below = job.metadata.reviewStandIn;
  const landed = lane.entries.some(
    e =>
      e.id === below?.job &&
      e.head === below.commit &&
      ['landed', 'landed-equivalent'].includes(e.state)
  );
  return landed ? undefined : below;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {string} id - Job
 * @param {string} head - Its commit
 * @returns {Promise<string|undefined>} The review that approved it, if a
 * standing approval would take that, which work of an issue never has */
async function ownApproval(ctx, p, id, head) {
  const { jobs } = ctx.services;
  const own = await jobs.latestReview(id);
  const outside = await isIssueWork(jobs, id);
  if (!own || outside) {
    return;
  }
  const row = {
    id,
    head,
    review: own.id,
    reviewedAt: Number(own.finishedAt),
  };
  // A program that asks for a review also writes its prompt.
  const independent = await jobs.independentReview(row);
  if (!independent) {
    return;
  }
  const approved = await approvalStands(ctx, p, /** @type {Entry} */ (row), []);
  return approved ? own.id : undefined;
}

/** What lands, a squash too, has the changes of a commit once merging it leaves
 * the target as it is. That the queue landed it once says too little, because
 * the target may have undone it since.
 * @param {GitOptions} options - Private repo
 * @param {string} target - Commit the candidate is built on
 * @param {string} commit - Below the candidate
 * @returns {Promise<boolean>} Whether the target has it */
async function onTarget(options, target, commit) {
  const contained = await includesCommit(options, target, commit);
  if (contained) {
    return true;
  }
  const fork = await gitTry(['merge-base', target, commit], options);
  if (fork === null) {
    return false;
  }
  const range = { base: target, head: commit, fork: fork.trim() };
  try {
    const found = await isContained(
      (args, input) => git(args, { ...options, input }),
      range
    );
    return found;
  } catch (error) {
    if (gaveNoAnswer(error)) {
      throw error;
    }
    return false;
  }
}

/** A review of work that starts above the target reads from the target, but
 * only what follows the start lands. This follows the starts of the jobs below
 * down to the target, while the repo holds them.
 * @param {ModuleContext} ctx - Leader
 * @param {GitOptions} options - Private repo with the target and the change
 * @param {{p:Project,entry:Entry}} work - Entry being built
 * @returns {Promise<StartCheck|undefined>} The commits from its start down that
 * the target lacks */
export async function checkStart(ctx, options, { p, entry }) {
  const { reviewedBase: from, base } = entry;
  if (!from || !base) {
    return;
  }
  /** @type {string[]} */
  const lacking = [];
  // A set also visits what is added while going through it.
  const commits = new Set([from]);
  for (const commit of commits) {
    const there = await onTarget(options, base, commit);
    if (there) {
      continue;
    }
    lacking.push(commit);
    const writers = await ctx.services.jobs.writersOf(p.id, commit);
    for (const job of writers) {
      const origin = await originalBase(ctx, job);
      if (origin) {
        commits.add(origin.base);
      }
    }
  }
  return { from, lacking };
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {string} commit - Below a reviewed start
 * @returns {Promise<boolean>} Whether an approved range ends on it */
async function reached(ctx, p, commit) {
  const writers = await ctx.services.jobs.writersOf(p.id, commit);
  for (const job of writers) {
    const origin = await originalBase(ctx, job);
    // A run that added nothing has no range of its own.
    if (!origin || origin.base === commit) {
      continue;
    }
    const approval = await ownApproval(ctx, p, job.id, commit);
    if (approval) {
      return true;
    }
  }
  return false;
}

/** Work the queue holds does not come with what stands on it: its changes
 * would be on the target otherwise. So an approval of it says too little,
 * whether it failed, was removed, still waits or was undone after it landed.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {string[]} lacking - Commits the target lacks
 * @returns {Promise<{commit:string,queued:boolean}|undefined>} The first that
 * the queue holds or no approved range reaches */
export async function unreachedStart(ctx, p, lane, lacking) {
  const heads = new Set(lane.entries.map(entry => entry.head));
  for (const commit of lacking) {
    const queued = heads.has(commit);
    if (queued) {
      return { commit, queued };
    }
    const covered = await reached(ctx, p, commit);
    if (!covered) {
      return { commit, queued };
    }
  }
}

/** An approval never covers the work its review stood on. That has to have
 * landed or have an approval of its own that a standing approval would take,
 * which work of an issue never has, and so has what it stood on.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {string} review - Approving review
 * @returns {Promise<string|undefined>} The job below that has neither */
export async function unapprovedBelow(ctx, p, lane, review) {
  // Whoever names the branches can make two records stand on each other.
  const seen = new Set();
  let below = await standsOn(ctx, lane, review);
  while (below && !seen.has(below.job)) {
    seen.add(below.job);
    const approval = await ownApproval(ctx, p, below.job, below.commit);
    if (!approval) {
      return below.job;
    }
    below = await standsOn(ctx, lane, approval);
  }
}

/** An approval inside a combined range can expire or be revoked while the
 * candidate waits, even if the newest one still stands.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Current replacement links
 * @param {Entry} entry - Work about to land */
export async function assertApprovals(ctx, p, lane, entry) {
  if (!entry.range) {
    return;
  }
  const { bases } = await contiguous(ctx, p, entry, {
    rows: replaced(lane, entry),
  });
  if (bases.join() !== entry.range.bases.join()) {
    throw conflict('An earlier approval in the reviewed range no longer holds');
  }
}

/** A fix may have checked out a later target than the original work.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Reviewed work
 * @returns {Promise<Origin|undefined>} Start of the reviewed diff */
async function originalBase(ctx, job) {
  // Only rounds in the same review series share a diff boundary. A
  // separately reviewed job can also continue a branch via fixOf.
  const root = job.autopilot?.root ?? job.id;
  let work = job;
  if (root !== job.id) {
    const parent = await ctx.services.jobs.get(root).catch(() => null);
    if (!parent || parent.projectId !== job.projectId) {
      return;
    }
    work = parent;
  }
  const { baseCommit: base, fixOf, fixCommit } = work.metadata;
  // Its reviewer must have started at the same commit.
  if (
    typeof base !== 'string' ||
    !/^[a-f0-9]{40}$/.test(base) ||
    reviewBase(work) !== base
  ) {
    return;
  }
  // A continuation starts at the target, below the work it continues. Its diff
  // omits files that work added and this one deleted, so an unchanged target
  // cannot prove that both landed.
  const net = Boolean(fixOf && (fixOf !== work.parentId || fixCommit !== base));
  const parent = !net && fixOf ? fixOf : undefined;
  // The approval covers a later round. The head an earlier one rejected is
  // still among the commits below it.
  return { base, net, reworked: net || root !== job.id, parent };
}
