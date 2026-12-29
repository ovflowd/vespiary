import { notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';

import { retireInput } from './wake.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @typedef {{line:string, by?:string, reason?:string, request?:string}} WakeMessage */

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {WakeMessage} message - Private message and receipt details
 * @returns {Promise<string>} Queue identifier
 */
export const queueMessage = async (runtime, message) => {
  const key = newId('wake');
  await runtime.services.kv.set(runtime.kv, key, message, { encrypt: true });
  return key;
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<(WakeMessage & {key:string})[]>} Messages in arrival order
 */
export const queuedMessages = async runtime => {
  const keys = await runtime.services.kv.keys(runtime.kv);
  const messages = [];
  for (const key of keys) {
    if (key.startsWith('wake_')) {
      const message = await runtime.kvGet(key);
      if (message) {
        messages.push({ key, ...message });
      }
    }
  }
  return messages;
};

/**
 * A separate marker survives a lost tmux response or a restart without
 * rewriting (possibly resurrecting) the sealed queue entry.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 * @returns {Promise<boolean>} Whether this is the first attempt
 */
export const reserveMessage = (runtime, key) =>
  runtime.services.kv.compareAndSet(
    runtime.kv,
    `attempt:${key}`,
    undefined,
    true
  );

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<Set<string>>} Entries withheld from automatic replay
 */
export const attemptedMessages = async runtime => {
  const keys = await runtime.services.kv.keys(runtime.kv);
  return new Set(
    keys.filter(key => key.startsWith('attempt:wake_')).map(key => key.slice(8))
  );
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Queue identifier
 */
export const removeMessage = async (runtime, key) => {
  await runtime.services.kv.transaction(async () => {
    await runtime.kvDelete(key);
    await runtime.kvDelete(`attempt:${key}`);
  });
  if (runtime.guard.submission?.messageKey === key) {
    runtime.guard.submission = null;
  }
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
  const messages = await queuedMessages(runtime);
  const attempted = await attemptedMessages(runtime);
  return messages.map(({ key, reason, line }) => ({
    id: key,
    kind: reason ?? 'chat',
    characters: line.length,
    state: attempted.has(key) ? 'unconfirmed' : 'queued',
  }));
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner under the session lock
 * @param {string} key - Validated wake identifier
 */
export const dropMessage = async (runtime, key) => {
  const message = await runtime.kvGet(key);
  if (!message) {
    throw notFound('Queued message not found. List messages again.');
  }
  await removeMessage(runtime, key);
};
