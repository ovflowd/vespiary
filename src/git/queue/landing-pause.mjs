import { MINUTE_MS } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutText } from '#core/text.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

/** A host that is away for longer than these tries, about an hour, needs a
 * person. */
const MAX_TRIES = 10;
const LONGEST_MS = 10 * MINUTE_MS;

/** @param {number} count - Failures in a row
 * @returns {number} Milliseconds until the next try */
const pauseAfter = count => Math.min(LONGEST_MS, 15000 * 2 ** (count - 1));

/** Failures in a row, by queue. A restart may ask at once.
 * @type {Map<string,{count:number,until:number}>} */
const outages = new Map();

/** Whether the last failure is too recent to ask the host again. Work that
 * waits for its range has a retry limit of its own.
 * @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue
 * @param {Iterable<Entry>} unproven - Work without a verified range
 * @returns {boolean} True to leave the host alone in this pass */
export const resting = (ctx, lane, unproven) =>
  (outages.get(lane.key)?.until ?? 0) > ctx.clock.now() &&
  [...unproven].every(e => e.state === 'failed');

/** @param {ModuleContext} ctx - Leader
 * @param {Lane} lane - Queue whose target could not be read
 * @param {unknown} error - Cause */
export function noteOutage(ctx, lane, error) {
  ctx.log.warn({ err: error }, 'Could not inspect merge history');
  const now = ctx.clock.now();
  const last = outages.get(lane.key);
  // Later failures belong to another outage.
  const count = last && now - last.until < MINUTE_MS ? last.count + 1 : 1;
  outages.set(lane.key, { count, until: now + pauseAfter(count) });
}

/**
 * @param {Lane} lane - Queue whose target was read completely
 * @returns {boolean} True if the lane had an outage marker to remove.
 */
export const noteAnswer = lane => outages.delete(lane.key);

/** Wait before asking again whether an interrupted push arrived.
 * @param {Entry} e - Landing without an outcome
 * @param {unknown} error - Why the host gave no answer
 * @param {number} now - Leader time
 * @returns {boolean} False once a person has to look */
export function askLater(e, error, now) {
  const attempt = e.cause === 'unanswered' ? (e.attempt ?? 0) + 1 : 1;
  if (attempt > MAX_TRIES) {
    return false;
  }
  Object.assign(e, {
    cause: 'unanswered',
    attempt,
    limit: MAX_TRIES,
    reason: cutText(
      scrubText(error instanceof Error ? error.message : String(error)),
      500
    ),
    retryAt: now + pauseAfter(attempt),
  });
  return true;
}

/** @param {Entry} e - Landing whose outcome is known, or needs a person */
export function answered(e) {
  if (e.cause === 'unanswered') {
    delete e.cause;
    delete e.attempt;
    delete e.limit;
    delete e.retryAt;
  }
}
