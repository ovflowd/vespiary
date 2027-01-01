/** Saves what the token guard keeps in memory, in batches. */

import { record } from './audit.mjs';
import {
  GUARD_BURST_WINDOW_MS,
  TOKEN_SOURCES_MAX,
} from './token-guard-constants.mjs';
import { saveHold, tellNewAddress } from './token-holds.mjs';
import { addActivity, dropOld, REPORTS_WAITING } from './token-rules.mjs';
import { saveSeen } from './token-sources.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @import { GuardState, SourceSeen } from './token-models.d.ts' */

/**
 * Adds what was seen of one address to what waits to be saved. A token keeps no
 * more waiting than it keeps saved, so many addresses fill no memory.
 *
 * @param {GuardState} state - What waits
 * @param {SourceSeen} next - What was seen
 * @returns {void}
 */
export const addSource = ({ sources }, next) => {
  const addresses = sources.get(next.subject) ?? new Map();
  const old = addresses.get(next.address);
  const latest = old && old.lastSeen > next.lastSeen ? old : next;

  // Put last again, so the first is the one not seen the longest.
  addresses.delete(next.address);
  addresses.set(next.address, {
    ...latest,
    firstSeen: Math.min(old?.firstSeen ?? next.firstSeen, next.firstSeen),
    count: (old?.count ?? 0) + next.count,
  });

  if (addresses.size > TOKEN_SOURCES_MAX) {
    addresses.delete(/** @type {string} */ (addresses.keys().next().value));
  }

  sources.set(next.subject, addresses);
};

/**
 * Forgets what no rule or report looks at any more.
 *
 * @param {GuardState} state - What is kept in memory
 * @param {number} now - The time
 * @returns {void}
 */
const forget = ({ reported, strain: latest, bursts }, now) => {
  for (const [subject, recent] of reported) {
    dropOld(recent, now);

    if (recent.size === 0) {
      reported.delete(subject);
    }
  }

  for (const [subject, times] of latest) {
    if (now - (times.at(-1) ?? 0) >= GUARD_BURST_WINDOW_MS) {
      latest.delete(subject);
    }
  }

  for (const [subject, { until }] of bursts) {
    if (until <= now) {
      bursts.delete(subject);
    }
  }
};

/**
 * Saves what was seen since the last time, what the rules reported and what
 * they refused, and tells of new addresses, in one transaction. What could not
 * be saved waits for the next time.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {GuardState} state - What waits
 * @returns {Promise<void>}
 */
export const flush = async (deps, state) => {
  const sources = [...state.sources.values()].flatMap(map => [...map.values()]);
  const activity = [...state.activity.values()];
  const reports = state.reports.splice(0);
  const waiting = [...state.holds];
  const holds = waiting.map(([, hold]) => hold);

  state.sources.clear();
  state.activity.clear();
  state.holds.clear();
  forget(state, deps.clock.now());

  if (sources.length + activity.length + reports.length + holds.length === 0) {
    return;
  }

  try {
    await deps.tx.run(async () => {
      const found = await saveSeen(deps, { sources, activity });

      for (const use of found) {
        await tellNewAddress(deps, use);
      }

      for (const hold of holds) {
        await saveHold(deps, hold);
      }

      for (const noted of reports) {
        const { tokenId, actor, rule, line, address, client, held } = noted;

        await record(deps, {
          actor: 'vespiary',
          via: 'daemon',
          action: 'token.guard',
          target: tokenId,
          tokenId,
          // Not under `token`, which the log masks.
          data: {
            label: actor.replace(/^token:/, ''),
            rule,
            line,
            address,
            client,
            held,
          },
        });
      }
    });
  } catch (error) {
    for (const source of sources) {
      addSource(state, source);
    }

    for (const count of activity) {
      addActivity(state, count);
    }

    // Those from before go first: what was noted first is what is kept.
    state.reports = [...reports, ...state.reports].slice(0, REPORTS_WAITING);
    // Those refused meanwhile are the latest of their kind.
    state.holds = new Map(
      [...waiting, ...state.holds].slice(0, REPORTS_WAITING)
    );

    throw error;
  }
};
