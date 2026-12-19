import { newId } from '#core/ids.mjs';

import { MESSAGE_ATTEMPTS, START_BACKOFF_MS } from './constants.mjs';

/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { TmuxDriver } from './tmux-driver.mjs' */

/**
 * @typedef {{line:string, requestKey?:string, log?:Record<string,unknown>}} Message
 * @typedef {{attempts:number, retryAt:number}} Attempt
 * @typedef {{id:string, message:Message, attempt:Attempt}} Delivery
 */

/** @param {OrchestratorRuntime} runtime - Recipient */
const namespace = runtime => `orchestrator.messages:${runtime.id}`;

/** @param {OrchestratorRuntime} runtime - Recipient */
export const queuedMessages = runtime =>
  runtime.services.kv.keys(namespace(runtime));

/**
 * Keep the encrypted message separate from its compare-and-set retry counter.
 * The queue belongs to the orchestrator across nodes, providers and modes.
 * @param {OrchestratorRuntime} runtime - Recipient
 * @param {Message} message - Direct input, already scrubbed
 */
export async function enqueueMessage(runtime, message) {
  const { kv } = runtime.services;
  const id = newId('wake');
  await kv.transaction(async () => {
    await kv.set(runtime.kv, id, message, { encrypt: true });
    await kv.set(namespace(runtime), id, {
      attempts: 0,
      retryAt: 0,
    });
  });
}

/**
 * Reserve the oldest message before starting external work. A crash between
 * submission and confirmation counts towards the same bound as a failed turn.
 * @param {OrchestratorRuntime} runtime - Recipient
 * @returns {Promise<Delivery | null>} The reserved message, if due
 */
export async function claimMessage(runtime) {
  const { kv } = runtime.services;
  const queue = namespace(runtime);
  const [id] = await kv.keys(queue);
  if (!id) {
    return null;
  }
  const now = runtime.clock.now();
  const previous = await kv.get(queue, id);
  if (!previous || previous.retryAt > now) {
    return null;
  }
  const leading = await runtime.stillLeader(
    'delivering an orchestrator message'
  );
  if (!leading || !runtime.active || runtime.manualStop) {
    return null;
  }
  if (previous.attempts >= MESSAGE_ATTEMPTS) {
    await finishMessage(runtime, { id, attempt: previous }, false);
    return null;
  }
  const attempts = previous.attempts + 1;
  const attempt = { attempts, retryAt: now + START_BACKOFF_MS[attempts] };
  const claimed = await kv.compareAndSet(queue, id, previous, attempt);
  if (!claimed) {
    return null;
  }
  const message = await runtime.kvGet(id);
  return { id, message, attempt };
}

/**
 * Only the holder can acknowledge delivery. Keep exhausted messages encrypted
 * for investigation, outside the pending queue.
 * @param {OrchestratorRuntime} runtime - Recipient
 * @param {Omit<Delivery,'message'> & {message?:Message}} delivery - Reservation
 * @param {boolean} sent - Confirmed by the provider
 */
export async function finishMessage(runtime, { id, attempt, message }, sent) {
  if (!sent && attempt.attempts < MESSAGE_ATTEMPTS) {
    return;
  }
  const { kv } = runtime.services;
  const acknowledged = await kv.transaction(async () => {
    const removed = await kv.compareAndSet(
      namespace(runtime),
      id,
      attempt,
      undefined
    );
    if (!removed) {
      return;
    }
    if (!sent) {
      await runtime.alert(
        'orchestrator.message_failed',
        'error',
        `Could not confirm message ${id} after ${MESSAGE_ATTEMPTS} attempts. Check the orchestrator session before resending.`
      );
      return;
    }
    await runtime.kvDelete(id);
    if (message?.log) {
      await runtime.logNudge(message.log);
    }
    return true;
  });
  if (acknowledged) {
    const now = runtime.clock.now();
    if (message?.requestKey) {
      runtime.guard.deliveredAt[message.requestKey] = now;
    } else {
      runtime.guard.lastNudgeAt = now;
    }
    await runtime.saveGuard();
  }
}

/**
 * A replacement tmux session inherits undelivered headless input.
 * @param {TmuxDriver} driver - Active session
 */
export async function deliverToPane(driver) {
  const { runtime } = driver;
  if (driver.pendingPaste) {
    return false;
  }
  const delivery = await claimMessage(runtime);
  if (!delivery) {
    return false;
  }
  const result = await driver.typeLine(delivery.message.line, () =>
    finishMessage(runtime, delivery, true)
  );
  if (result === 'deferred' && !driver.pendingPaste) {
    await releaseMessage(runtime, delivery);
    return false;
  }
  await finishMessage(runtime, delivery, result === 'sent');
  return true;
}

/**
 * Return a reservation when the session changed before provider startup.
 * @param {OrchestratorRuntime} runtime - Recipient
 * @param {Delivery} delivery - Unused reservation
 */
export async function releaseMessage(runtime, { id, attempt }) {
  await runtime.services.kv.compareAndSet(namespace(runtime), id, attempt, {
    attempts: attempt.attempts - 1,
    retryAt: 0,
  });
}
