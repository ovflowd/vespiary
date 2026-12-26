import { doctorParticipants, workKeys } from './wake.mjs';

/** @import { DoctorState, PendingWork } from './types.d.ts' */

export const STALE_MS = 15 * 60_000;
export const RESPONSE_MS = 5 * 60_000;

/**
 * Time each item independently so a replacement queue never inherits a restart.
 * @param {DoctorState | undefined} previous - Last pass
 * @param {PendingWork} pending - This instance's work
 * @param {number|null} lastStatusAt - Its own board section
 * @param {number} now - Current time
 * @returns {DoctorState} Current episode
 */
export const observeDoctor = (previous, pending, lastStatusAt, now) => {
  const waiting = Object.fromEntries(
    workKeys(pending).map(key => [key, previous?.waiting[key] ?? now])
  );
  if (
    !Object.keys(waiting).length &&
    previous &&
    !Object.keys(previous.waiting).length &&
    previous.lastStatusAt === lastStatusAt
  ) {
    return previous;
  }
  const since = Math.max(
    lastStatusAt ?? 0,
    Math.min(now, ...Object.values(waiting))
  );
  if (
    previous &&
    previous.lastStatusAt === lastStatusAt &&
    previous.phase !== 'watching'
  ) {
    // Phase deadlines move after each attempt. Membership can only shrink.
    const episodeKeys = doctorParticipants(previous).filter(
      key => waiting[key] !== undefined
    );
    if (episodeKeys.length) {
      return { ...previous, waiting, episodeKeys };
    }
  }
  const episodeKeys = Object.keys(waiting).filter(
    key => now - Math.max(lastStatusAt ?? 0, waiting[key]) >= STALE_MS
  );
  return {
    phase: 'watching',
    since,
    lastStatusAt,
    waiting,
    episodeKeys,
    blocked: false,
  };
};

/**
 * Only a confirmed blank prompt can be woken or replaced.
 * @param {DoctorState} state - Episode
 * @param {number} now - Current time
 * @param {boolean} safe - Ready, idle and visibly empty
 * @returns {"alert" | "blocked" | "hold" | "recover" | "wake" | "watch"}
 * The guard action permitted by the current phase and prompt state.
 */
export const doctorAction = (state, now, safe) => {
  if (!Object.keys(state.waiting).length) {
    return 'watch';
  }
  if (state.phase === 'gave up') {
    return 'hold';
  }
  if (
    now - state.since <
    (state.phase === 'watching' ? STALE_MS : RESPONSE_MS)
  ) {
    return state.phase === 'watching' ? 'watch' : 'hold';
  }
  if (state.phase === 'recovery attempted') {
    return 'alert';
  }
  if (!safe) {
    return 'blocked';
  }
  return state.phase === 'watching' ? 'wake' : 'recover';
};

/**
 * Keep private work keys and terminal receipts out of public status.
 * @param {DoctorState | undefined} state - Saved episode
 * @returns {Pick<DoctorState, 'phase' | 'since' | 'lastStatusAt' | 'blocked' |
 * 'blockedReason'> | null}
 * The visible episode state, or null when there is no episode.
 */
export const doctorSummary = state =>
  state
    ? {
        phase: state.phase,
        since: state.since,
        lastStatusAt: state.lastStatusAt,
        blocked: state.blocked,
        ...(state.blockedReason && { blockedReason: state.blockedReason }),
      }
    : null;
