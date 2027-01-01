/** What the token guard keeps and counts. */

import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

/** How many addresses are kept of a token, besides those a person allowed. */
export const TOKEN_SOURCES_MAX = 20;

/** The longest address and client name kept: the caller writes both. */
export const TOKEN_ADDRESS_MAX = 64;
export const TOKEN_CLIENT_MAX = 100;

/** How long what a token did is counted. */
export const TOKEN_ACTIVITY_MS = 30 * DAY_MS;

/** An address is known for a token once it carried it for this long. */
export const KNOWN_ADDRESS_MS = DAY_MS;

/** A token younger than this is new to the guard. */
export const NEW_TOKEN_MS = HOUR_MS;

/** This many sensitive or refused requests in the window make the guard hold. */
export const GUARD_BURST = 20;
export const GUARD_BURST_WINDOW_MS = MINUTE_MS;
export const GUARD_BURST_HOLD_MS = 10 * MINUTE_MS;

/**
 * Of one token, a rule, line and address is reported once in this time, and no
 * more than so many of them, so no thief floods the log. Owners are told once
 * in this time of one token and reason.
 */
export const GUARD_REPORT_EVERY_MS = HOUR_MS;
export const GUARD_REPORTS_MAX = 20;

/**
 * So many new addresses of one token are named in that time. One alert says
 * there were more.
 */
export const NEW_ADDRESSES_TOLD = 5;

/** For this long after an upgrade an unknown address is only reported. */
export const GUARD_LEARN_MS = 7 * DAY_MS;

/**
 * What was refused of a token is listed, to be allowed, this long, and no more
 * than so many of them. What was tried is kept this long at most.
 */
export const TOKEN_HOLDS_MS = 7 * DAY_MS;
export const TOKEN_HOLDS_MAX = 20;
export const TOKEN_TRIED_MAX = 300;

/** Vespiary makes these for itself, for every job: their addresses are no news. */
export const OWN_TOKEN_ROLES = Object.freeze([
  'agent',
  'orchestrator',
  'runner',
]);
