import { newId } from '#core/ids.mjs';

import { evaluateGuard, holdsWakes } from './guard.mjs';
import { wakePrompt } from './headless.mjs';
import { beforeDelivery } from './wake.mjs';

/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */

/**
 * @typedef {{line:string, by?:string, reason?:string, request?:string}} WakeMessage
 */

/**
 * Give each accepted line its own sealed entry. A departing leader can
 * never overwrite messages queued by its successor when removing a batch.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {WakeMessage} message - Direct message and receipt details
 */
export const queueMessage = async (runtime, message) => {
  await runtime.services.kv.set(runtime.kv, newId('wake'), message, {
    encrypt: true,
  });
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
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {WakeMessage & {key:string}} message - One delivered message
 */
export const acknowledgeMessage = async (
  runtime,
  { key, request, by, reason }
) => {
  const leading = await runtime.stillLeader('acknowledging a queued message');
  if (!leading) {
    return;
  }
  runtime.guard.lastNudgeAt = runtime.clock.now();
  if (request) {
    runtime.guard.deliveredAt[request] = runtime.clock.now();
  }
  if (by) {
    await runtime.logNudge({ by, reason });
  }
  await runtime.kvDelete(key);
};

/**
 * Ordinary events carry no caller data. Re-read pending work under the
 * session lock, including messages that predate this controller.
 * @param {HeadlessDriver} driver - Active session
 */
export const flushEvents = async driver => {
  const { runtime } = driver;
  try {
    await runtime.serial(async () => {
      if (
        runtime.active &&
        !runtime.manualStop &&
        !driver.running &&
        !holdsWakes(runtime.guard.usageLimit, runtime.clock.now())
      ) {
        await driver.tick();
      }
    });
  } catch (err) {
    runtime.log.error({ err }, 'headless wake failed');
  }
};

/**
 * @param {HeadlessDriver} driver - Active session
 * @param {Extract<import('./types.d.ts').GuardAction,{type:'nudge'|'heartbeat'}>} action - Wake to deliver
 * @param {import('./types.d.ts').GuardState} planned - Guard state after delivery
 */
export const startWake = (driver, action, planned) => {
  const { runtime } = driver;
  const nudge = action.type === 'nudge';
  const prompt = nudge ? wakePrompt([action.text]) : action.text;
  const refs = nudge ? action.approvalRefs : [];
  driver.startTurn(prompt, action.type, refs, async () => {
    const leading = await runtime.stillLeader('recording a headless wake');
    if (!leading) {
      return;
    }
    runtime.guard = planned;
    await runtime.logNudge({
      reason: nudge ? 'work' : 'heartbeat',
      jobIds: nudge ? action.jobIds : [],
    });
  });
};

/**
 * @param {HeadlessDriver} driver - Active session
 * @returns {Promise<boolean>} Whether a queued turn started preparation
 */
export const deliverQueued = async driver => {
  const { runtime } = driver;
  if (holdsWakes(runtime.guard.usageLimit, runtime.clock.now())) {
    return false;
  }
  const messages = await queuedMessages(runtime);
  if (!messages.length) {
    return false;
  }
  const manual = messages.length === 1 && messages[0].by;
  const prompt = manual
    ? messages[0].line
    : wakePrompt(messages.map(item => item.line));
  return driver.startTurn(prompt, manual ? 'manual' : 'event', [], async () => {
    for (const message of messages) {
      await acknowledgeMessage(runtime, message);
    }
  });
};

/**
 * A manual restart can switch modes before the headless debounce expires.
 * @param {import('./tmux-driver.mjs').TmuxDriver} driver - Active session
 */
export const deliverQueuedToPane = async driver => {
  const { runtime } = driver;
  if (runtime.guard.usageLimit) {
    return false;
  }
  const [message] = await queuedMessages(runtime);
  if (!message) {
    return false;
  }
  const delivery = await driver.typeLine(message.line);
  if (delivery !== 'sent') {
    return false;
  }
  await acknowledgeMessage(runtime, message);
  return true;
};

/**
 * Leave delivery receipts provisional until the provider has a process.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {import('./types.d.ts').PaneObservation} observation - Last turn
 */
export const evaluateHeadless = async (runtime, observation) => {
  const settings = await runtime.orchestratorSettings();
  const messaging = await runtime.services.settings.get('messaging');
  const pending = await runtime.gatherPending();
  const result = evaluateGuard({
    now: runtime.clock.now(),
    state: runtime.guard,
    observation,
    pending,
    settings: settings.guard,
    dialogAlertMs: messaging.approvals.timeoutSec * 1000,
  });
  runtime.guard = beforeDelivery(runtime.guard, result);
  await runtime.publishUsageLimit();
  runtime.observe(result.idleMs, result.pending, {
    busy: false,
    dialog: false,
  });

  return result;
};

/**
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {string[]} refs - Decisions named in a completed turn
 */
export const acknowledgeDecisions = async (runtime, refs) => {
  const leading = await runtime.stillLeader('recording headless approvals');
  if (leading) {
    for (const ref of refs) {
      runtime.decidedApprovals.delete(ref);
    }
  }
};
