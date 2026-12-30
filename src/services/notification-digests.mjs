import { DIGEST_PENDING, DIGEST_SENT, inboxOf } from './notifications.mjs';

/** @import {Person,ServiceDeps,Services} from './types.d.ts' */

// Keep the original namespace so existing completion lines still replay.
const DIGEST_POSITIONS = 'notification-sent-completions';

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
 * Record successful delivery independently of the remaining batch's age.
 * @param {{services:Services,clock:ServiceDeps['clock']}} deps - Leader messaging
 * @param {string} id - Personal channel key
 * @param {{seen:Set<string>,queue:Record<string,number>,sent:{row:{key:string,at:number},keys:string[]}[],channel:string}} batch - Remaining and delivered notices
 */
export const recordBatch = async (
  { services, clock },
  id,
  { seen, queue, sent, channel }
) => {
  for (const { row, keys } of sent) {
    for (const key of keys) {
      seen.add(key);
      delete queue[key];
    }
    seen.add(row.key);
  }
  await services.kv.transaction(async () => {
    const keys = [...seen].slice(-1000);
    await services.kv.set(DIGEST_SENT, id, keys);
    if (channel === 'web') {
      const previous = await services.kv.get(DIGEST_POSITIONS, id);
      const positions = { ...previous };
      for (const { row } of sent) {
        positions[row.key] = row.at;
      }
      const live = keys.filter(key => Object.hasOwn(positions, key));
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
 * @returns {(person:Person) => ReturnType<typeof inboxOf>} A scoped digest reader
 */
export const digestInbox = (kv, clock, services) => async person => {
  const id = `person:${person.id}:web`;
  const [pending, sent, positions] = await Promise.all([
    kv.get(DIGEST_PENDING, id),
    kv.get(DIGEST_SENT, id),
    kv.get(DIGEST_POSITIONS, id),
  ]);
  const keep = new Set(sent);
  return inboxOf(services(), person, clock.now(), {
    limit: Infinity,
    keep,
    pending: { ...positions, ...pending },
  });
};
