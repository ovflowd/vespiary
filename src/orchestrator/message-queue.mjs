/**
 * Messages waiting to be typed. One that may have reached a terminal is moved
 * under `held:`, which no delivery reads, so it is never typed twice: it stays
 * there until it is seen submitted or a person drops it.
 */

import { notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { retireInput } from './wake.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @typedef {{line:string, by?:string, reason?:string, request?:string}} WakeMessage */

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {WakeMessage} message - Private message and receipt details
 */
export const queueMessage = async (runtime, message) => {
  await runtime.services.kv.set(runtime.kv, newId('wake'), message, {
    encrypt: true,
  });
};

const HELD = 'held:';

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 * @param {boolean} [held] - Look for the reserved copy
 * @returns {Promise<WakeMessage|undefined>} Stored payload
 */
export const getMessage = (runtime, key, held = false) =>
  runtime.kvGet(held ? HELD + key : key);

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<(WakeMessage & {key:string, held:boolean})[]>} Messages in arrival order
 */
export const messageEntries = async runtime => {
  const keys = await runtime.services.kv.keys(runtime.kv);
  const messages = [];
  for (const storedKey of keys) {
    const held = storedKey.startsWith(HELD);
    const key = held ? storedKey.slice(HELD.length) : storedKey;
    if (key.startsWith('wake_')) {
      const message = await getMessage(runtime, key, held);
      if (message) {
        messages.push({ ...message, key, held });
      }
    }
  }
  return messages.toSorted((a, b) => a.key.localeCompare(b.key));
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<(WakeMessage & {key:string})[]>} Stored payloads in arrival order
 */
export const queuedMessages = async runtime => {
  const entries = await messageEntries(runtime);
  return entries.map(({ held: _held, ...message }) => message);
};

/**
 * Keep exactly one sealed copy. Older leaders only select wake_ keys.
 * Lock the source so a concurrent drop cannot resurrect it.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 * @param {boolean} reserve - Hold the message, or make it eligible again
 * @returns {Promise<boolean>} Whether a message moved
 */
const moveMessage = (runtime, key, reserve) => {
  const { kv } = runtime.services;
  const held = HELD + key;
  const [from, to] = reserve ? [key, held] : [held, key];
  return kv.transaction(async () => {
    const message = await kv.get(runtime.kv, from, { lock: true });
    if (!message) {
      return false;
    }
    await kv.set(runtime.kv, to, message, { encrypt: true });
    await kv.delete(runtime.kv, from);
    return true;
  });
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 * @returns {Promise<boolean>} Whether delivery was reserved
 */
export const reserveMessage = (runtime, key) => moveMessage(runtime, key, true);

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 * @returns {Promise<boolean>} Whether the message was made eligible again
 */
export const releaseMessage = (runtime, key) =>
  moveMessage(runtime, key, false);

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<string[]>} Entries withheld from automatic replay
 */
export const heldMessages = async runtime => {
  const keys = await runtime.services.kv.keys(runtime.kv);
  return keys
    .filter(key => key.startsWith(`${HELD}wake_`))
    .map(key => key.slice(HELD.length));
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 */
export const removeMessage = async (runtime, key) => {
  await runtime.services.kv.transaction(async () => {
    await runtime.kvDelete(key);
    await runtime.kvDelete(HELD + key);
  });
  if (runtime.guard.outstanding?.messageKey === key) {
    retireInput(runtime.guard);
  }
};

/**
 * Show enough to identify a nudge without exposing the private input.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<{id:string,kind:string,characters:number,state:string}[]>} Queue metadata
 */
export const listMessages = async runtime => {
  const messages = await messageEntries(runtime);
  return messages.map(({ key, reason, line, held }) => ({
    id: key,
    kind: reason ?? 'chat',
    characters: line.length,
    state: held ? 'unconfirmed' : 'queued',
  }));
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner under the session lock
 * @param {string} key - Validated wake identifier
 */
export const dropMessage = async (runtime, key) => {
  const queued = await getMessage(runtime, key);
  const held = await getMessage(runtime, key, true);
  if (!queued && !held) {
    throw notFound('Queued message not found. List messages again.');
  }
  await removeMessage(runtime, key);
};

/**
 * 0.1.2 kept a message it had typed under its queue key, from where this
 * version would type it again. Hold those the restored guard still names.
 * @param {OrchestratorRuntime} runtime - Session owner, its guard restored
 */
export const holdTyped = async runtime => {
  const { outstanding, submission } = runtime.guard;
  const queued = outstanding?.kind === 'queued' ? outstanding : undefined;
  const earlier = /** @type {{messageKey?: string} | null} */ (submission);
  for (const key of [queued?.messageKey, earlier?.messageKey]) {
    if (key) {
      await reserveMessage(runtime, key);
    }
  }
  if (earlier?.messageKey) {
    runtime.guard.submission = null;
  }
  // One never seen in the box would otherwise block every later message.
  if (queued?.provisional) {
    delete runtime.guard.outstanding;
  }
};
