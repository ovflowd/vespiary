import { conflict } from '#core/errors.mjs';

import { DEVICE_MAX_ACTIVE } from './constants.mjs';

/** @import { DeviceOwner, DeviceSession, Manager } from './device.mjs' */

/**
 * Makes room for one more sign-in, before the first `await`, so that several
 * asked for at once are counted too. A person has one at a time: a new one ends
 * the one they left waiting. Those of people and of Vespiary's accounts are
 * counted apart, so nobody keeps owners from signing in.
 *
 * @param {Pick<Manager, 'sessions' | 'starting'>} manager - The sessions
 * @param {DeviceOwner} owner - Who starts it
 * @param {(session: DeviceSession) => void} end - Ends the one left waiting
 * @returns {void}
 */
export const claimStart = ({ sessions, starting: begun }, owner, end) => {
  const { personId } = owner;
  const waiting = [...sessions.values()].filter(
    session => session.state === 'waiting'
  );
  const starting = [...begun];
  const earlier = waiting.find(
    session => personId && session.owner.personId === personId
  );

  if (
    earlier?.saving ||
    starting.some(item => personId && item.personId === personId)
  ) {
    throw conflict(
      'another sign-in of yours is not finished yet; try again in a moment'
    );
  }

  const others = [
    ...waiting.filter(session => session !== earlier).map(item => item.owner),
    ...starting,
  ].filter(item => Boolean(item.personId) === Boolean(personId));

  if (others.length >= DEVICE_MAX_ACTIVE) {
    throw conflict(
      'too many device sign-ins are waiting; finish or cancel one'
    );
  }

  if (earlier) {
    end(earlier);
  }

  begun.add(owner);
};
