import { conflict } from '#core/errors.mjs';
import { git, gitTry } from '#executor/git.mjs';

import { access, includesCommit, fetchHistory, readBase } from './land.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

/** @param {Entry} e - Reviewed work
 * @param {string} tip - Verified containing commit */
export function equivalent(e, tip) {
  delete e.retryAt;
  e.state = 'landed-equivalent';
  e.observedBase = tip;
  e.candidate = tip;
  e.reason = 'Target already contains the reviewed change';
}

/** @param {Job} job - Completed integration
 * @param {string} tip - Current target
 * @param {string} source - Pinned remote */
export function cleanIntegration(job, tip, source) {
  const m = job.metadata;
  return (
    job.state === 'succeeded' &&
    !job.error &&
    !job.pushError &&
    !m.gitError &&
    m.mergeSource === source &&
    m.baseCommit === tip &&
    m.commit === tip &&
    m.commits === 0 &&
    m.committed === false &&
    job.resultSummary?.trim() === completeReport
  );
}

export const completeReport = 'INTEGRATED\nEQUIVALENCE: COMPLETE';

/** Patch IDs ignore whitespace and survive reverts. Require a clean merge
 * that leaves the target tree unchanged, even for an agent-reported squash.
 * @param {import('#executor/types.d.ts').GitOptions} options - Private repo
 * @param {{source:string,tip:string}} target - Protected branch
 * @param {Entry} entry - Reviewed revision
 * @param {boolean} [reported] - Agent attested to complete integration */
export async function contains(
  options,
  { source, tip },
  entry,
  reported = false
) {
  const { head, reviewedBase } = entry;
  if (tip === head) {
    return true;
  }
  if (!reviewedBase) {
    return false;
  }
  const ancestor = await includesCommit(options, tip, head);
  if (!ancestor) {
    const fetched = await gitTry(
      ['fetch', '--no-tags', '--', source, head],
      options
    );
    if (fetched === null) {
      return undefined;
    }
  }
  // The target may already have incorporated and reverted a prefix before
  // enrollment. Its merge base with head would omit that prefix.
  const valid = await includesCommit(options, head, reviewedBase);
  if (!valid) {
    return false;
  }
  const trees = await git(
    ['rev-parse', `${reviewedBase}^{tree}`, `${head}^{tree}`],
    options
  );
  const [before, after] = trees.trim().split('\n');
  if (before === after) {
    return false;
  }
  if (!ancestor && !reported) {
    const match = await matchingPatches(options, tip, head);
    if (!match) {
      return false;
    }
  }
  const merged = await gitTry(
    ['merge-tree', '--write-tree', `--merge-base=${reviewedBase}`, tip, head],
    options
  );
  const target = await git(['rev-parse', `${tip}^{tree}`], options);
  return merged?.trim() === target.trim();
}

/** Exclude merges and require a patch match for every incoming commit.
 * @param {import('#executor/types.d.ts').GitOptions} options - Private repo
 * @param {string} tip - Target
 * @param {string} head - Reviewed revision */
async function matchingPatches(options, tip, head) {
  const count = await git(['rev-list', '--count', `${tip}..${head}`], options);
  const patches = await git(['cherry', tip, head], options);
  const lines = patches.trim().split('\n');
  return (
    lines.length === Number(count) &&
    lines.every(line => /^- [a-f0-9]{40}$/.test(line))
  );
}

/** Share one target fetch across all waiting entries. Unavailable history
 * leaves work eligible for normal integration and credential retries.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry[]} entries - Work to inspect */
async function inspect(ctx, p, lane, entries) {
  await using cleanup = new AsyncDisposableStack();
  try {
    const { options } = await access(ctx, p, cleanup, entries[0]);
    const tip = await readBase(p.source, lane.base, options);
    const pending = entries.filter(e => e.inspected !== tip);
    if (!pending.length) {
      return;
    }
    await git(['init', '--bare', '--quiet'], options);
    await fetchHistory(options, p.source, lane.base, tip);
    for (const entry of pending) {
      const found = await contains(options, { source: p.source, tip }, entry);
      if (found !== undefined) {
        entry.inspected = tip;
      }
      if (found) {
        equivalent(entry, tip);
      }
    }
  } catch (error) {
    ctx.log.warn({ err: error }, 'Could not inspect merge history');
  }
}

/** A fix may have checked out a later target than the original work.
 * @param {ModuleContext} ctx - Daemon
 * @param {Job} job - Reviewed work */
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
  // The target checkout and the continued branch can differ. Without a
  // confirmed starting commit, leave the range to integration.
  if (fixOf && (fixOf !== work.parentId || fixCommit !== base)) {
    return;
  }
  return typeof base === 'string' && /^[a-f0-9]{40}$/.test(base)
    ? base
    : undefined;
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Queue including new entry
 * @param {Job} job - Reviewed work */
export async function rejectDuplicate(ctx, p, lane, job) {
  const entries = lane.entries;
  const added = entries.at(-1);
  if (!added) {
    throw conflict('Missing reviewed entry');
  }
  for (const e of entries.slice(0, -1)) {
    if (['removed', 'landed', 'landed-equivalent'].includes(e.state)) {
      continue;
    }
    if (!e.sourceBranch && added.sourceBranch) {
      const source = await ctx.services.jobs.get(e.id);
      e.sourceBranch =
        source.metadata.mergeBranch ?? source.branch ?? undefined;
    }
    if (
      e.head === added.head ||
      (added.sourceBranch && e.sourceBranch === added.sourceBranch)
    ) {
      throw conflict('Source branch or reviewed commit already queued');
    }
  }
  added.reviewedBase = await originalBase(ctx, job);
  await inspect(ctx, p, lane, [added]);
  if (added.state === 'landed-equivalent') {
    throw conflict(`Reviewed work already landed on ${added.observedBase}`);
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Leased queue */
export async function sweep(ctx, p, lane) {
  const waiting = lane.entries.filter(
    e => e.state === 'waiting' && (e.retryAt ?? 0) <= ctx.clock.now()
  );
  if (!waiting.length || lane.paused || (lane.sweepAt ?? 0) > ctx.clock.now()) {
    return;
  }
  lane.sweepAt = ctx.clock.now() + 60000;
  await inspect(ctx, p, lane, waiting);
}
