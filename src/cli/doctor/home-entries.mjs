import { currentUserName } from '#core/process.mjs';
import { foreignAdvice } from '#executor/home-writes.mjs';

/** @import { Check } from '../types.d.ts' */
/** @import { DaemonEnvironment } from './types.d.ts' */

/**
 * Whether anything among the programs and settings of the daemon's user
 * belongs to another user. It is what the daemon found at its start and still
 * finds there, so no home is walked again; only paths are shown.
 *
 * @param {DaemonEnvironment | null} environment - What the daemon runs with,
 * null from one that does not say
 * @returns {Check} The check
 */
export const homeEntriesCheck = environment => {
  const base = { id: 'home-entries', label: 'programs and settings' };
  const found = environment?.foreignEntries;

  if (!found && environment?.executor?.agentUser) {
    return {
      ...base,
      status: 'warn',
      detail:
        found === null
          ? 'the daemon has not finished looking through its home, or could not: see its log'
          : 'the daemon does not say (older than this CLI?): restart Vespiary',
    };
  }

  if (!found) {
    return {
      ...base,
      status: 'skip',
      detail: environment
        ? 'only looked at with an agent user'
        : 'needs the daemon on this machine',
    };
  }

  if (found.length === 0) {
    return {
      ...base,
      status: 'ok',
      detail: 'none belongs to another user',
    };
  }

  const user = environment?.user ?? currentUserName() ?? "the daemon's user";

  return {
    ...base,
    status: 'warn',
    detail: `${foreignAdvice(user, found)} Then restart Vespiary.`,
    data: { paths: found },
  };
};
