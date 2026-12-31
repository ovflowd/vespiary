import { DAY_MS } from '#core/constants.mjs';
import { isVespiaryError } from '#core/errors.mjs';

import { turnedDownBy } from './approvals.mjs';
import { stamp } from './digest.mjs';
import { rebuildFailure } from './failure-cause.mjs';
import { saveFinished } from './finished-work.mjs';
import { live, retire } from './hygiene.mjs';
import { replacementHistory } from './range-approval.mjs';
import { reviewExpired } from './review-approval.mjs';
import { group } from './summary.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */

const HOUR = 3600000;

/** @template T
 * @param {Promise<T>} read - Lookup of a record that may be deleted
 * @returns {Promise<T|null>} The record, if it still exists */
async function existing(read) {
  try {
    const found = await read;
    return found;
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_NOT_FOUND') {
      throw error;
    }
    return null;
  }
}

/** Someone decided on this entry or is about to, or a repair still runs.
 * @param {ModuleContext} ctx - Leader
 * @param {Entry} e - Failed work
 * @returns {Promise<boolean>}
 * True while disposal would supersede an active decision or repair.
 */
async function held(ctx, e) {
  const { approvals, jobs } = ctx.services;
  if (awaitingRebuild(e)) {
    return true;
  }
  if (e.approved) {
    return true;
  }
  if (e.decisionRef) {
    const approval = await existing(approvals.get(e.decisionRef));
    if (approval && ['pending', 'approved'].includes(approval.state)) {
      return true;
    }
  }
  for (const id of [e.repair?.active, e.gate?.job, e.gate?.review, e.fix]) {
    if (!id) {
      continue;
    }
    const job = await existing(jobs.get(id));
    if (job && ['queued', 'leased', 'running'].includes(job.state)) {
      return true;
    }
  }
  return false;
}

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - All dependencies, including work outside the comparison batch
 * @param {Entry[]} entries - Live work compared with the target
 * @param {number} hours - Longest time to keep a failure, or 0 for ever */
export async function retireFailed(ctx, lane, entries, hours) {
  if (!hours) {
    return;
  }
  const needed = new Set(lane.entries.filter(live).flatMap(e => e.depends));
  const before = ctx.clock.now() - hours * HOUR;
  for (const e of entries) {
    if (
      needed.has(e.id) ||
      e.state !== 'failed' ||
      (e.failedAt ?? Infinity) > before
    ) {
      continue;
    }
    const keep = await held(ctx, e);
    if (!keep) {
      retire(e, `Failed for more than ${hours} hours`);
    }
  }
}

/** Drop old history from the queue record. Live work still needs the entries
 * it depends on. The rounds and repairs behind an entry leave together with it.
 * An unexpired review could enter the queue again, so its outcome stays on
 * record.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Leased queue
 * @param {{historyDays:number,staleDays:number}} policy - Retention */
export async function tidy(ctx, p, lane, { historyDays, staleDays }) {
  const now = ctx.clock.now();
  stamp(lane, now);
  /**
   * @param {Entry} e - Queue entry
   * @returns {boolean}
   * True when both the retired history and review age have expired.
   */
  const old = e =>
    group(e) === 'Retired' &&
    now - (e.leftAt ?? now) > historyDays * DAY_MS &&
    reviewExpired(now, e.reviewedAt, staleDays);
  const needed = new Set(lane.entries.filter(live).flatMap(e => e.depends));
  const roots = lane.entries.filter(e => !old(e) || needed.has(e.id));
  // A rejection must not run out: a later round of the work reads it here.
  for (const e of lane.entries.filter(old)) {
    const { vetoes } = await turnedDownBy(ctx, lane, e);
    if (vetoes.length) {
      roots.push(e);
    }
  }
  const kept = replacementHistory(lane, roots, true);
  for (const e of lane.entries.filter(row => !kept.has(row.id))) {
    await saveFinished(ctx.services, p, lane, e);
  }
  lane.entries = lane.entries.filter(e => kept.has(e.id));
}

/** Give failures from before the upgrade a pass through recovery. While
 * a replacement awaits its review, the original still owns dependencies.
 * @param {Entry} e - Failed work
 * @returns {boolean} Whether a rebuild can still replace this entry */
function awaitingRebuild(e) {
  return (
    e.rebuild === 'started' ||
    e.rebuild === 'pending' ||
    (!e.rebuild && !e.fix && rebuildFailure(e))
  );
}
