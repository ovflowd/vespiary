import { randomUUID } from 'node:crypto';

import { scrubText } from '#core/scrub.mjs';

import { createKvService } from '../kv.mjs';

/** @import {Deps} from './autopilot.mjs' */

const namespace = 'review.publication-pass';
const markMs = 60000;
const renewMs = 15000;

/** Marks a pass of retries in the shared store while it pushes, so no daemon of
 * the cluster gives up on work that it is pushing or has yet to reach. The mark
 * of a daemon that stopped runs out.
 *
 * @param {Deps} deps - Services
 * @returns {{id:string,hold:()=>Promise<void>,end:()=>Promise<void>}} `hold`
 * sets the mark and keeps it, `end` removes it */
export function publicationPass(deps) {
  const kv = createKvService(deps);
  const id = randomUUID();
  /** @type {NodeJS.Timeout|undefined} */
  let timer;

  /** @returns {Promise<void>} Once the mark lasts from now */
  const mark = () => kv.set(namespace, id, deps.clock.now() + markMs);

  /** A mark that cannot be kept only runs out early. */
  const renew = async () => {
    try {
      await mark();
    } catch (error) {
      deps.log.warn(
        { error: scrubText(String(error)) },
        'Publication mark not renewed'
      );
    }
  };

  /** @returns {Promise<void>} Once the pass is marked */
  const hold = async () => {
    if (timer) {
      return;
    }
    await mark();
    timer = setInterval(renew, renewMs);
    timer.unref();
  };

  /** @returns {Promise<void>} Once no mark is left */
  const end = async () => {
    if (timer) {
      clearInterval(timer);
      await kv.delete(namespace, id);
    }
  };

  return { id, hold, end };
}

/** @param {Deps} deps - Services
 * @param {string} [id] - One pass, or any
 * @returns {Promise<boolean>} Whether it is pushing on some daemon */
export async function isPushing(deps, id) {
  const kv = createKvService(deps);
  let ids = id ? [id] : [];
  if (!id) {
    ids = await kv.keys(namespace);
  }
  let pushing = false;
  for (const key of ids) {
    const until = await kv.get(namespace, key);
    if (until > deps.clock.now()) {
      pushing = true;
    } else {
      await kv.delete(namespace, key);
    }
  }
  return pushing;
}
