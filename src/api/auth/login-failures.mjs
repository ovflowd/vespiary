import { isIPv6 } from 'node:net';

import { MINUTE_MS } from '#core/constants.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Clock } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */

/** How long after one failed sign-in from an address the next goes unlogged. */
export const FAILED_LOGIN_WINDOW_MS = MINUTE_MS;

/** The most failed sign-ins logged in one window, from every address. */
export const MAX_FAILED_LOGINS = 10;

/** The most addresses remembered; the oldest is forgotten first. */
const MAX_ADDRESSES = 1000;

/** When each address last had a failed sign-in recorded. */
const recorded = new Map();

/** The window the global count is for, and what was left unlogged since. */
const totals = { windowStart: 0, logged: 0, unlogged: 0 };

/**
 * The address a failed sign-in counts against: an IPv6 address by its /64,
 * which one host usually holds whole, anything else as is.
 *
 * @param {string} ip - The address
 * @returns {string} The key
 */
export const addressKey = ip => {
  if (!isIPv6(ip) || ip.includes('.')) {
    return ip;
  }

  const [head = '', tail] = ip.split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? front
      : [...front, ...Array(8 - front.length - back.length).fill('0'), ...back];

  return `${groups.slice(0, 4).join(':')}::/64`;
};

/**
 * Whether a failed sign-in from an address gets an entry: once a window per
 * address, and at most `MAX_FAILED_LOGINS` a window from all of them.
 *
 * @param {string} key - The address's key
 * @param {number} now - The time
 * @returns {boolean} True when it does
 */
const takesEntry = (key, now) => {
  const last = recorded.get(key);

  if (now - totals.windowStart >= FAILED_LOGIN_WINDOW_MS) {
    totals.windowStart = now;
    totals.logged = 0;
  }

  if (
    (last !== undefined && now - last < FAILED_LOGIN_WINDOW_MS) ||
    totals.logged >= MAX_FAILED_LOGINS
  ) {
    totals.unlogged += 1;

    return false;
  }

  recorded.delete(key);
  recorded.set(key, now);
  totals.logged += 1;

  if (recorded.size > MAX_ADDRESSES) {
    recorded.delete(recorded.keys().next().value);
  }

  return true;
};

/**
 * Audits a failed passkey sign-in as `auth.login.failed`, once a minute per
 * address (an IPv6 /64) and at most `MAX_FAILED_LOGINS` a minute in all, so
 * someone trying again and again fills no log; an entry counts the failures
 * left unlogged before it. A store that fails costs only the entry, never
 * the answer.
 *
 * @param {{ services: Services, clock: Clock }} ctx - The audit log and the
 * clock
 * @param {FastifyRequest} request - The sign-in request
 * @param {{ reason: string, credentialId?: string | null }} failure - Why it
 * failed, and the passkey it named
 * @returns {Promise<void>}
 */
export const recordFailedLogin = async (
  { services, clock },
  request,
  failure
) => {
  const ip = request.ip ?? 'unknown';

  if (!takesEntry(addressKey(ip), clock.now())) {
    return;
  }

  const unlogged = totals.unlogged;

  totals.unlogged = 0;

  try {
    await services.audit.record({
      actor: 'anonymous',
      via: 'web',
      action: 'auth.login.failed',
      target: failure.credentialId ?? null,
      data: {
        ip,
        reason: failure.reason,
        ...(unlogged > 0 ? { unlogged } : {}),
      },
    });
  } catch (error) {
    request.log.warn({ err: error }, 'could not audit a failed sign-in');
  }
};

/**
 * Forgets every address and count, for tests.
 *
 * @returns {void}
 */
export const resetFailedLogins = () => {
  recorded.clear();
  totals.windowStart = 0;
  totals.logged = 0;
  totals.unlogged = 0;
};
