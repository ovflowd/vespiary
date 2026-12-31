import { group } from './summary.mjs';

/** @import {LaneContext} from './types.d.ts' */
/** @import {Lane,Entry} from './merge.mjs' */
/** @typedef {{since:number,at:number,counts:Record<string,number>}} Digest */

/** A long queue retires over several passes. Report once they stop, or after a
 * while on a target that never rests. */
const QUIET_MS = 60000;
const LONGEST_MS = 900000;

/** @param {Entry} e - Work the queue retired
 * @param {string} base - Target branch
 * @returns {string} A short explanation suitable for the queue history.
 */
function cause(e, base) {
  if (e.state === 'landed-equivalent') {
    return `already on ${base}`;
  }
  if (e.state === 'superseded') {
    return 'replaced by newer work';
  }
  const text = (e.reason ?? '').replace(/^job \S+ not found$/, 'job deleted');
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Count what the queue retires on its own. Ordinary review rounds replace
 * live entries all day, so only a replaced failure counts.
 * @param {Lane} old - Stored queue
 * @param {Lane} next - Updated copy
 * @param {number} now - Leader time */
export function tally(old, next, now) {
  const before = new Map(old.entries.map(e => [e.id, e.state]));
  for (const e of next.entries) {
    const state = before.get(e.id);
    const counts =
      ['landed-equivalent', 'retired'].includes(e.state) ||
      (e.state === 'superseded' && state === 'failed');
    const added = state === undefined && e.state !== 'landed-equivalent';
    if (added || state === e.state || !counts) {
      continue;
    }
    const digest = next.digest ?? { since: now, at: now, counts: {} };
    const key = cause(e, next.base);
    digest.at = now;
    digest.counts[key] = (digest.counts[key] ?? 0) + 1;
    next.digest = digest;
  }
}

/** @param {Lane} lane - Queue about to be saved
 * @param {number} now - Leader time */
export function flushDigest(lane, now) {
  const { digest } = lane;
  if (
    digest &&
    (now - digest.at >= QUIET_MS || now - digest.since >= LONGEST_MS)
  ) {
    delete lane.digest;
  }
}

/** Send the finished digest in the transaction that clears it.
 * @param {LaneContext} ctx - Leader
 * @param {Lane} old - Stored queue
 * @param {Lane} next - Updated copy */
export async function sendDigest(ctx, old, next) {
  if (!old.digest || next.digest?.since === old.digest.since) {
    return;
  }
  const rows = Object.entries(old.digest.counts).toSorted(
    (a, b) => b[1] - a[1]
  );
  const total = rows.reduce((sum, [, count]) => sum + count, 0);
  const why = rows.map(([text, count]) => `${count} ${text}`).join(', ');
  const title = `Merge queue retired ${total} ${total === 1 ? 'entry' : 'entries'}`;
  await ctx.services.eventsLog.append('alert', {
    subject: { kind: 'project', id: next.project },
    data: {
      level: 'info',
      kind: 'merge.digest',
      projectId: next.project,
      alertTitle: `${title} for ${next.name} → ${next.base}: ${why}`,
      text: `${title} for ${next.name} → ${next.base}: ${why}`,
      details: { message: why, base: next.base, counts: old.digest.counts },
    },
  });
}

/** Record persisted transitions while leaving older unchanged states undated.
 * @param {Lane} old - Stored queue
 * @param {Lane} next - Updated copy
 * @param {number} now - Leader time */
export function stampTransitions(old, next, now) {
  const before = new Map(old.entries.map(e => [e.id, e]));
  for (const e of next.entries) {
    const prior = before.get(e.id);
    if (e.hostCiWait && group(e) !== 'Landing') {
      delete e.hostCiWait;
    }
    if (prior?.state !== e.state || prior?.review !== e.review) {
      e.stateAt = now;
    } else if (prior.stateAt !== undefined) {
      e.stateAt = prior.stateAt;
    }
  }
}

/** Unlike `leftAt`, this is never set for a landing from before the update that
 * nobody recorded the time of.
 * @param {Lane} old - Stored queue
 * @param {Lane} next - Updated copy
 * @param {number} now - Leader time */
export function stampLandings(old, next, now) {
  const before = new Map(old.entries.map(e => [e.id, e.state]));
  for (const e of next.entries) {
    if (
      ['landed', 'landed-equivalent'].includes(e.state) &&
      before.get(e.id) !== e.state
    ) {
      e.finishedAt = now;
    }
  }
}

/** Record when an entry failed or left. Entries from earlier releases start
 * their wait at the upgrade, unless they say when they landed.
 * @param {Lane} lane - Queue about to be saved
 * @param {number} now - Leader time */
export function stamp(lane, now) {
  for (const e of lane.entries) {
    if (e.state === 'failed') {
      if (e.failedAt === undefined) {
        e.failedAt = now;
        e.failedAtEstimated = true;
      }
    } else {
      delete e.failedAt;
      delete e.failedAtEstimated;
    }
    if (group(e) === 'Retired') {
      delete e.accepted;
      if (e.leftAt === undefined) {
        e.leftAt = e.finishedAt ?? now;
        if (e.finishedAt === undefined) {
          e.leftAtEstimated = true;
        }
      }
    } else {
      delete e.leftAt;
      delete e.leftAtEstimated;
    }
  }
}
