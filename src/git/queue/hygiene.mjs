import { conflict, isVespiaryError } from '#core/errors.mjs';

import { needsReconciliation, waitingEntry } from './edit-entry.mjs';
import { unapprove } from './entry-approvals.mjs';
import { missingOrConflict } from './errors.mjs';
import { currentReplacement, replaced } from './range-approval.mjs';
import { assertOrigins } from './repair-origin.mjs';
import { includesCommit } from './reviewed-range.mjs';
import { reviewed, sourceBranch } from './state.mjs';
import { group } from './summary.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { QueuePosition, Entry, Lane } from './types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job, Project } from '#services/types.d.ts' */

/**
 * @param {Entry} e - Stored work
 * @returns {boolean}
 * True for an entry that can still participate in dependency resolution.
 */
export const live = e =>
  group(e) !== 'Retired' && !needsReconciliation(e) && !e.inFlight;

/** @typedef {{services:{jobs:Pick<ModuleContext['services']['jobs'],'get'|'workRoot'>}}} SeriesContext */

/** @param {SeriesContext} ctx - Job lookups
 * @param {Job} work - Published job
 * @returns {Promise<string[]>} The work and everything it continues. The last id names the series */
const lineage = async (ctx, work) => {
  /** @type {Set<string>} */
  const seen = new Set();
  let job = work;
  while (!seen.has(job.id)) {
    seen.add(job.id);
    const series = job.autopilot?.root;
    const id = series && series !== job.id ? series : job.parentId;
    if (!id) {
      break;
    }
    const parent = await ctx.services.jobs.get(id);
    if (parent.projectId !== work.projectId) {
      break;
    }
    job = parent;
  }
  return [...seen, job.autopilot?.root ?? job.id];
};

/**
 * Older queues used a rerun's id for the rerun and all its descendants.
 * Resolve every live entry from the durable series before comparing it.
 * @param {SeriesContext} ctx - Job lookups
 * @param {Entry} entry - Queue entry
 * @param {Job} [work] - Already loaded job
 */
async function refreshSeries(ctx, entry, work) {
  let series;
  try {
    series = await ctx.services.jobs.workRoot(entry.id);
  } catch (error) {
    // Leave deleted jobs to prune. Their recorded links still apply.
    if (!work && isVespiaryError(error) && error.code === 'E_NOT_FOUND') {
      return;
    }
    throw error;
  }
  if (series !== entry.id) {
    entry.series = series;
    return;
  }
  let job = work;
  if (!job) {
    job = await ctx.services.jobs.get(entry.id);
  }
  const line = await lineage(ctx, job);
  entry.series = line.at(-1);
}

/** A rejection of a removed round holds the later ones, which find it by their
 * series alone. Rounds with a replacement keep the link instead.
 * @param {SeriesContext} ctx - Job lookups
 * @param {Lane} lane - Project queue */
async function refreshRemoved(ctx, lane) {
  for (const e of lane.entries) {
    if (e.state === 'removed' && !e.supersededBy) {
      await refreshSeries(ctx, e);
    }
  }
}

/** Another round of the original replaces its check repair without holding it.
 * @param {ModuleContext} ctx - Leader
 * @param {GitOptions} options - Private repo with the reviewed head
 * @param {Lane} lane - Leased queue
 * @param {{entry:Entry,source:Job}} work - Entry and its job
 * @returns {Promise<string[]>} Replaced check repairs that this work continues or contains */
export async function heldRepairs(ctx, options, lane, { entry, source }) {
  const rows = replaced(lane, entry).filter(row => row.gate?.of);
  if (!rows.length) {
    return [];
  }
  const line = await lineage(ctx, source);
  const held = [];
  for (const { id, head } of rows) {
    const contained = await includesCommit(options, entry.head, head);
    if (contained || line.includes(id)) {
      held.push(id);
    }
  }
  return held;
}

/** @param {Entry} e - Obsolete entry
 * @param {string} reason - Audit detail */
export function retire(e, reason) {
  e.state = 'retired';
  e.reason = reason;
  unapprove(e);
  delete e.ready;
  delete e.retryAt;
}

/** @param {Lane} lane - Project queue
 * @param {Entry} old - Prior round
 * @param {Entry} next - Replacement */
const replace = (lane, old, next) => {
  if (!live(old) && old.state !== 'retired') {
    throw conflict('Entry needs reconciliation');
  }
  retire(old, `Replaced by ${next.id}`);
  old.state = 'superseded';
  redirect(lane, old, next);
};

/** @param {Lane} lane - Project queue
 * @param {Entry} old - Prior approval
 * @param {Entry} next - Live replacement */
function redirect(lane, old, next) {
  // Removed and retired entries missed redirects while they were inactive.
  const inherited = old.depends.map(
    id => currentReplacement(lane, id)?.id ?? id
  );
  old.supersededBy = next.id;
  next.depends = [...new Set([...next.depends, ...inherited])].filter(
    id => id !== old.id && id !== next.id
  );
  for (const item of lane.entries.filter(live)) {
    item.depends = item.depends.map(id => (id === old.id ? next.id : id));
  }
}

/** Keep removal history intact. Only publish the proposed links together
 * once every dependency can follow the live replacement without a cycle.
 * @param {Lane} lane - Project queue
 * @param {Entry[]} removed - Approvals contributing to the proven range
 * @param {Entry} next - Live replacement
 * @returns {boolean} Whether the redirects are safe */
export function linkRemoved(lane, removed, next) {
  if (!removed.length) {
    return true;
  }
  const entries = lane.entries.map(e => ({ ...e }));
  const proposed = { ...lane, entries };
  const replacement = entries[lane.entries.indexOf(next)];
  for (const old of removed) {
    redirect(proposed, entries[lane.entries.indexOf(old)], replacement);
  }
  if (cycleBlocked(proposed).length) {
    return false;
  }
  for (const [index, copy] of entries.entries()) {
    Object.assign(lane.entries[index], copy);
  }
  return true;
}

/** Work that is still approved must not disappear with its repair. It returns
 * to the queue with the attempts it already used.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {QueuePosition} work - Leased queue and the entry that may no longer land
 * @param {string} reason - Audit detail */
export async function withdraw(ctx, p, { lane, entry: e }, reason) {
  retire(e, reason);
  const original = lane.entries.find(row => row.id === e.gate?.of);
  if (!original) {
    return;
  }
  try {
    const job = await ctx.services.jobs.get(original.id);
    const { id } = await reviewed(ctx, p, job);
    if (id !== original.review || job.metadata.commit !== original.head) {
      return;
    }
  } catch (error) {
    if (!isVespiaryError(error)) {
      throw error;
    }
    return;
  }
  const note = `Repair ${e.id} was withdrawn. ${reason}`;
  const next = {
    ...waitingEntry(original),
    gate: { attempts: e.gate?.attempts ?? 0 },
    history: [...(original.history ?? []), note].slice(-20),
  };
  lane.entries[lane.entries.indexOf(original)] = next;
  replace(lane, e, next);
}

/** Apply local admission rules to a proposed lane before remote inspection.
 * @param {SeriesContext} ctx - Job lookups
 * @param {Lane} lane - Queue including new entry
 * @param {Job} job - Reviewed work
 * @returns {Promise<Entry>} Proposed entry after replacing older rounds */
export async function checkAddition(ctx, lane, job) {
  const entries = lane.entries;
  const added = entries.at(-1);
  if (!added) {
    throw conflict('Missing reviewed entry');
  }
  await supersede(ctx, lane, job, added);
  for (const e of entries.slice(0, -1)) {
    if (group(e) === 'Retired') {
      continue;
    }
    if (!e.sourceBranch && added.sourceBranch) {
      const source = await ctx.services.jobs.get(e.id);
      e.sourceBranch = sourceBranch(source);
    }
    if (
      e.head === added.head ||
      (added.sourceBranch && e.sourceBranch === added.sourceBranch)
    ) {
      throw conflict('Source branch or reviewed commit already queued');
    }
  }
  return added;
}

/** @param {SeriesContext} ctx - Job lookups
 * @param {Lane} lane - Updated queue
 * @param {Job} job - New head
 * @param {Entry} added - Newly approved entry */
export async function supersede(ctx, lane, job, added) {
  await refreshSeries(ctx, added, job);
  await refreshRemoved(ctx, lane);
  for (const e of lane.entries) {
    if (e === added || (group(e) === 'Retired' && e.state !== 'retired')) {
      continue;
    }
    if (e.state === 'retired' && !e.series) {
      continue;
    }
    if (live(e) || !e.series) {
      await refreshSeries(ctx, e);
    }
    if (e.series === added.series) {
      // A repair retired with its original must not keep that work out once it
      // is approved again.
      const withdrawn = e.state === 'retired' && e.gate?.of;
      if (e.id > added.id && !withdrawn) {
        throw conflict('Superseded by newer work');
      }
      replace(lane, e, added);
    }
  }
  if (cycleBlocked(lane).length) {
    throw conflict('Queue dependency cycle');
  }
}

/** A failed entry waits for its own fix, which is a newer round of the same
 * work. It cannot land, and the approved fix replaces it.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Leased queue */
export async function prune(ctx, p, lane) {
  const newest = new Map();
  const entries = lane.entries
    .filter(live)
    .toSorted((a, b) => b.id.localeCompare(a.id));
  const before = new Map(entries.map(e => [e, e.series]));
  for (const e of entries) {
    if (e.state === 'failed' && e.fix) {
      await refreshSeries(ctx, e);
      continue;
    }
    try {
      const job = await ctx.services.jobs.get(e.id);
      await refreshSeries(ctx, e, job);
      e.sourceBranch ??= sourceBranch(job);
      const replacement = newest.get(e.series);
      if (replacement) {
        replace(lane, e, replacement);
        continue;
      }
      const review = await reviewed(ctx, p, job);
      if (review.id !== e.review || job.metadata.commit !== e.head) {
        const reason = 'Review no longer covers this head';
        await withdraw(ctx, p, { lane, entry: e }, reason);
        continue;
      }
      await assertOrigins(ctx, p, lane, e);
      newest.set(e.series, e);
    } catch (error) {
      if (!missingOrConflict(error)) {
        throw error;
      }
      await withdraw(ctx, p, { lane, entry: e }, error.message);
    }
  }
  if (entries.some(e => e.series !== before.get(e))) {
    await refreshRemoved(ctx, lane);
  }
  for (const entry of cycleBlocked(lane)) {
    entry.state = 'failed';
    entry.reason = 'Queue dependency cycle';
  }
}

/** Remove resolvable dependencies until only cycles and their dependents remain.
 * @param {Lane} lane - Proposed queue after all redirects
 * @returns {Entry[]}
 * Entries that cannot proceed after resolvable dependency edges are removed.
 */
function cycleBlocked(lane) {
  const active = lane.entries.filter(live);
  const pending = new Map(active.map(e => [e.id, 0]));
  /** @type {Map<string,string[]>} */
  const children = new Map();
  for (const entry of active) {
    const parents = entry.depends.filter(id => pending.has(id));
    pending.set(entry.id, parents.length);
    for (const parent of parents) {
      const list = children.get(parent) ?? [];
      list.push(entry.id);
      children.set(parent, list);
    }
  }
  const ready = active.filter(e => !pending.get(e.id)).map(e => e.id);
  for (const id of ready) {
    pending.delete(id);
    for (const child of children.get(id) ?? []) {
      const count = Number(pending.get(child)) - 1;
      pending.set(child, count);
      if (!count) {
        ready.push(child);
      }
    }
  }
  return active.filter(e => pending.has(e.id));
}
