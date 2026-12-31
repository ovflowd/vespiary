import { deliveryHistory, rememberDelivery } from './notification-history.mjs';
import { DIGEST_PENDING, DIGEST_SENT, inboxOf } from './notifications.mjs';

/** @import {Store} from '#store/types.d.ts' */
/** @import {OccurrenceGroups} from './notification-groups.mjs' */
/** @import {Person,ServiceDeps,Services} from './types.d.ts' */
/** @typedef {{seen:Set<string>,legacy:Set<string>}} DigestHistorySnapshot */

// Keep the original namespace so existing completion lines still replay.
const DIGEST_POSITIONS = 'notification-sent-completions';
const REPLAY_LIMIT = 1000;

/**
 * @param {Services} services - Shared delivery state
 * @param {string} id - Personal channel key
 * @param {Record<string,number>} queue - First eligible time by notice
 */
export const savePending = async (services, id, queue) => {
  if (Object.keys(queue).length) {
    await services.kv.set(DIGEST_PENDING, id, queue);
  } else {
    await services.kv.delete(DIGEST_PENDING, id);
  }
};

/**
 * Bind digest history to the shared store and preserve pre-upgrade keys.
 * @param {Store} store - Shared database
 * @param {Services['kv']} kv - Legacy history
 * @returns {{snapshot:(id:string)=>Promise<DigestHistorySnapshot>,
 * read:(id:string)=>Promise<string[]>,
 * remember:(id:string,keys:Iterable<string>)=>Promise<void>}} Digest history
 */
export const createDigestHistory = (store, kv) => {
  /**
   * @param {string} id - Personal channel key
   * @returns {Promise<DigestHistorySnapshot>} Delivered keys and legacy headlines
   */
  const snapshot = async id => {
    /** @type {string[] | undefined} */
    const saved = await kv.get(DIGEST_SENT, id);
    const legacy = saved ?? [];
    const seen = await deliveryHistory(store, id, legacy);
    return { seen: new Set(seen), legacy: new Set(legacy) };
  };
  return {
    snapshot,
    /** @param {string} id - Personal channel key
     * @returns {Promise<string[]>} All delivered keys */
    async read(id) {
      const { seen } = await snapshot(id);
      return [...seen];
    },
    remember: rememberDelivery.bind(null, store),
  };
};

/**
 * Record successful delivery independently of the remaining batch's age.
 * @param {{services:Services,clock:ServiceDeps['clock']}} deps - Leader messaging
 * @param {string} id - Personal channel key
 * @param {{queue:Record<string,number>,sent:{row:{key:string,at:number},keys:string[]}[],channel:string}} batch - Remaining and delivered notices
 */
export const recordBatch = async (
  { services, clock },
  id,
  { queue, sent, channel }
) => {
  const carried = sent.flatMap(({ keys }) => keys);
  for (const key of carried) {
    delete queue[key];
  }
  await services.kv.transaction(async () => {
    await services.digestHistory.remember(id, carried);
    if (channel === 'web') {
      const previous = await services.kv.get(DIGEST_POSITIONS, id);
      const positions = { ...previous };
      for (const { row } of sent) {
        positions[row.key] = row.at;
      }
      // Bound the lookback for archived chat lines independently of deduplication.
      const live = Object.keys(positions).slice(-REPLAY_LIMIT);
      if (live.length) {
        await services.kv.set(
          DIGEST_POSITIONS,
          id,
          Object.fromEntries(live.map(key => [key, positions[key]]))
        );
      } else if (previous) {
        await services.kv.delete(DIGEST_POSITIONS, id);
      }
    }
    await services.kv.set('notification-last-sent', id, clock.now());
    await savePending(services, id, queue);
  });
};

/**
 * Resolve only live, currently authorized sources for Dashboard chat digests.
 * @param {Services['kv']} kv - Shared delivery state
 * @param {ServiceDeps['clock']} clock - Current time
 * @param {() => Services} services - Initialized services
 * @returns {(person:Person, occurrenceGroups?:OccurrenceGroups) => ReturnType<typeof inboxOf>} A scoped digest reader
 */
export const digestInbox =
  (kv, clock, services) => async (person, occurrenceGroups) => {
    const id = `person:${person.id}:web`;
    const [pending, sent, positions] = await Promise.all([
      kv.get(DIGEST_PENDING, id),
      kv.get(DIGEST_SENT, id),
      kv.get(DIGEST_POSITIONS, id),
    ]);
    return inboxOf(services(), person, clock.now(), {
      limit: Infinity,
      occurrenceGroups,
      keep: new Set([
        ...(sent?.slice(-REPLAY_LIMIT) ?? []),
        ...Object.keys(positions ?? {}),
      ]),
      pending: { ...positions, ...pending },
    });
  };
