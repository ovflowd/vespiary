import { DAY_MS } from '#core/constants.mjs';
import { scrubText } from '#core/scrub.mjs';

import { item } from './notification-sources.mjs';

/** @import { Item } from './notification-sources.mjs' */
/** @import { Services } from './types.d.ts' */

// Whoever holds a person's token approves landings as them, so they are told of
// each one.

const NOTES = 'landing.byToken';
const KEPT_MS = 7 * DAY_MS;

/** @param {{ services: Pick<Services, 'kv'>, clock: { now: () => number } }} ctx - Daemon
 * @param {{ personId?: string|null, tokenId?: string, actor: string }} auth - The token that approved
 * @param {string} job - Whose landing */
export const noteTokenLanding = async ({ services, clock }, auth, job) => {
  const at = clock.now();
  await services.kv.prune(NOTES, at - KEPT_MS);
  await services.kv.set(NOTES, `${auth.personId}:${auth.tokenId}:${job}`, {
    at,
    job,
    token: auth.actor.replace(/^token:/, ''),
  });
};

/** @param {Services} s - Live sources
 * @param {string} personId - Whose tokens
 * @param {number} now - Clock
 * @param {Item[]} rows - Destination */
export const tokenLandingNotices = async (s, personId, now, rows) => {
  const all = await s.kv.keys(NOTES);
  for (const key of all.filter(name => name.startsWith(`${personId}:`))) {
    const note = await s.kv.get(NOTES, key);
    if (note && note.at > now - KEPT_MS) {
      rows.push(
        item('security', `${key}:${note.at}`, [
          `Your token “${scrubText(note.token, 120)}” approved a landing`,
          `It approved ${note.job} as you. If that was not you, revoke the token.`,
          note.at,
          `/jobs/${note.job}`,
          'warning',
        ])
      );
    }
  }
};
