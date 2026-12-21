import { conflict, isVespiaryError } from '#core/errors.mjs';

import { needsReconciliation } from './edit-entry.mjs';
import { reviewed } from './queue-state.mjs';
import { group } from './queue-summary.mjs';
/** @import {Entry,Lane} from './merge.mjs' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job,Project} from '#services/types.d.ts' */

/** @param {Entry} e - Stored work */
export const live = e =>
  group(e) !== 'Retired' && !needsReconciliation(e) && !e.inFlight;

/** @param {ModuleContext} ctx - Leader
 * @param {Job} work - Published job */
async function root(ctx, work) {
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
  return job.autopilot?.root ?? job.id;
}

/** @param {Entry} e - Obsolete entry
 * @param {string} reason - Audit detail */
export function retire(e, reason) {
  e.state = 'retired';
  e.reason = reason;
  delete e.approved;
  delete e.retryAt;
}

/** @param {Lane} lane - Project queue
 * @param {Entry} old - Prior round
 * @param {Entry} next - Replacement */
function replace(lane, old, next) {
  if (!live(old) && old.state !== 'retired') {
    throw conflict('Entry needs reconciliation');
  }
  retire(old, `Replaced by ${next.id}`);
  old.state = 'superseded';
  old.supersededBy = next.id;
  next.depends = [...new Set([...next.depends, ...old.depends])].filter(
    id => id !== old.id && id !== next.id
  );
  for (const item of lane.entries.filter(live)) {
    item.depends = item.depends.map(id => (id === old.id ? next.id : id));
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Lane} lane - Updated queue
 * @param {Job} job - New head
 * @param {Entry} added - Newly approved entry */
export async function supersede(ctx, lane, job, added) {
  added.series = await root(ctx, job);
  for (const e of lane.entries) {
    if (e === added || (group(e) === 'Retired' && e.state !== 'retired')) {
      continue;
    }
    if (e.state === 'retired' && !e.series) {
      continue;
    }
    if (!e.series) {
      const prior = await ctx.services.jobs.get(e.id);
      e.series = await root(ctx, prior);
    }
    if (e.series === added.series) {
      if (e.id > added.id) {
        throw conflict('Superseded by newer work');
      }
      replace(lane, e, added);
    }
  }
  if (cycleBlocked(lane).length) {
    throw conflict('Queue dependency cycle');
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Project
 * @param {Lane} lane - Leased queue */
export async function prune(ctx, p, lane) {
  const newest = new Map();
  const entries = lane.entries
    .filter(live)
    .toSorted((a, b) => b.id.localeCompare(a.id));
  for (const e of entries) {
    try {
      const job = await ctx.services.jobs.get(e.id);
      if (!e.series) {
        e.series = await root(ctx, job);
      }
      e.sourceBranch ??= job.metadata.mergeBranch ?? job.branch ?? undefined;
      const replacement = newest.get(e.series);
      if (replacement) {
        replace(lane, e, replacement);
        continue;
      }
      const review = await reviewed(ctx, p, job);
      if (review.id !== e.review || job.metadata.commit !== e.head) {
        retire(e, 'Review no longer covers this head');
        continue;
      }
      newest.set(e.series, e);
    } catch (error) {
      if (
        !isVespiaryError(error) ||
        !['E_NOT_FOUND', 'E_CONFLICT'].includes(error.code)
      ) {
        throw error;
      }
      retire(e, error.message);
    }
  }
  for (const entry of cycleBlocked(lane)) {
    entry.state = 'failed';
    entry.reason = 'Queue dependency cycle';
  }
}

/** Remove resolvable dependencies until only cycles and their dependents remain.
 * @param {Lane} lane - Proposed queue after all redirects */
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
