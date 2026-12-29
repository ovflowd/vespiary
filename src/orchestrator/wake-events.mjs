import { hasErrorCode } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { usageLimitOf } from '#providers/limits.mjs';

import { blameTurn } from './account.mjs';
import { RESUME_REASONS } from './constants.mjs';
import { detectHeadlessDecision, recordAnswers } from './decisions.mjs';
import { evaluateGuard, holdsWakes } from './guard.mjs';
import { wakePrompt } from './headless.mjs';
import { nudgeLine, withRequestWake } from './messages.mjs';
import { resumePromptFor } from './resume.mjs';
import { dropPause } from './usage-pause.mjs';
import {
  beforeDelivery,
  requestKey,
  retireInput,
  usageProbe,
} from './wake.mjs';

/** @import { TmuxDriver } from './tmux/driver.mjs' */
/** @import { UsageLimit } from '#providers/types.d.ts' */
/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/**
 * @import {
 * GuardAction,
 * GuardResult,
 * GuardState,
 * PaneObservation,
 * PendingWork,
 * Prepared,
 * SavedSession,
 * TurnResult,
 * } from './types.d.ts'
 */

const QUEUED_RETRY_MS = 60_000;

/**
 * @typedef {{line:string, by?:string, reason?:string, request?:string, receipt?:number}} WakeMessage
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
 * A queued owner line belongs to exactly one wait and one orchestrator.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {string} key - Request revision captured with the line
 * @returns {Promise<boolean>}
 * Whether this exact waiting revision is still assigned here.
 */
export const currentOwnerRequest = async (runtime, key) => {
  const [, id] = key.split(':');
  const item = await runtime.services.requests.get(id).catch(error => {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }
    throw error;
  });
  return (
    item?.waitingOn === 'agent' &&
    requestKey(item) === key &&
    runtime.coordinator.owns(runtime.id, 'request', id)
  );
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {WakeMessage & {key:string}} message - Durable entry
 * @returns {Promise<boolean>}
 * Whether the queued wake still refers to open work or a valid retry.
 */
const currentMessage = async (runtime, { request, key }) => {
  if (!request) {
    return true;
  }
  const current = await currentOwnerRequest(runtime, request);
  if (current) {
    return true;
  }
  const leading = await runtime.stillLeader('retiring obsolete owner input');
  if (leading) {
    await runtime.kvDelete(key);
    if (runtime.guard.submission?.messageKey === key) {
      runtime.guard.submission = null;
    }
    if (runtime.guard.outstanding?.messageKey === key) {
      retireInput(runtime.guard);
    }
  }
  return false;
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @returns {Promise<(WakeMessage & { key: string; })[]>}
 * The queued messages still eligible for delivery.
 */
const pendingMessages = async runtime => {
  const messages = await queuedMessages(runtime);
  const pending = [];
  for (const message of messages) {
    const current = await currentMessage(runtime, message);
    if (current) {
      pending.push(message);
    }
  }
  return pending;
};

/**
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {WakeMessage & {key:string}} message - One delivered message
 */
export const acknowledgeMessage = async (
  runtime,
  { key, request, by, reason, receipt }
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
    await runtime.logNudge({ by, reason, receipt });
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
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {string} providerId - Provider that owns the session
 * @returns {string} The saved-session key scoped to one node and provider.
 */
export const headlessSessionKey = (runtime, providerId) =>
  `session:${runtime.nodeId}:${providerId}`;

/**
 * Records a failed turn, and the session or the account to blame for it. Any
 * failure but a usage limit ends a pause, so the guard's usual wakes take over.
 *
 * @param {HeadlessDriver} driver - Active session
 * @param {Prepared} prepared - What the turn ran with
 * @param {TurnResult} result - The turn's result, with its error
 * @param {boolean} resumed - Whether it resumed a saved session
 * @returns {Promise<(UsageLimit & { login: { provider: string, accountId: string | null } }) | null>}
 * The usage limit it hit, if any
 */
export const failTurn = async (
  driver,
  prepared,
  { error, exitCode, sessionId, signedOut },
  resumed
) => {
  const { runtime } = driver;
  const { adapter, account } = prepared;
  const detail = String(error);
  runtime.lastError = detail;
  runtime.log.warn(
    { error: detail, exitCode },
    'headless orchestrator turn failed'
  );

  const limit = usageLimitOf(detail, runtime.clock.now());
  if (!limit) {
    await dropPause(runtime);
  }
  if (resumed && !sessionId && !limit) {
    // The CLI could not open the saved session, which says nothing about the
    // account: the next turn starts afresh.
    await runtime.kvDelete(headlessSessionKey(runtime, adapter.id));
  } else {
    await blameTurn(driver, prepared, { error: detail, signedOut }, limit);
  }

  await runtime.setState('failed', { error: detail });

  const login = { provider: adapter.id, accountId: account?.id ?? null };
  return limit && { ...limit, login };
};

/**
 * The session a turn resumes, if any. Sessions live in the account's home, so
 * one saved under another account is dropped; a turn that cannot resume and
 * is not a resume prompt already gets one in front.
 *
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {object} turn - The turn
 * @param {SavedSession | undefined} turn.saved - The provider's saved session
 * @param {string} turn.providerId - The provider
 * @param {string | null} turn.accountId - The account the turn runs with
 * @param {string} turn.prompt - The turn's prompt
 * @param {string} turn.reason - Why the turn runs
 * @returns {Promise<{ sessionId: string | undefined, text: string }>} The
 * session to resume and the prompt to send
 */
export const resumeHeadlessTurn = async (
  runtime,
  { saved, providerId, accountId, prompt, reason }
) => {
  const sessionId =
    saved && saved.accountId === accountId ? saved.id : undefined;
  if (saved && !sessionId) {
    await runtime.kvDelete(headlessSessionKey(runtime, providerId));
  }

  if (sessionId || RESUME_REASONS.has(reason)) {
    return { sessionId, text: prompt };
  }

  const pending = await runtime.gatherPending();
  const preamble = await resumePromptFor(runtime, {
    reason: 'its previous session could not be resumed',
    continued: false,
    pending,
  });

  return { sessionId, text: `${preamble}\n\n${prompt}` };
};

/**
 * @param {HeadlessDriver} driver - Active session
 * @param {string} reason - Why the session starts
 * @param {'start'|'restart'} wake - Turn trigger
 * @param {boolean} continued - Whether the session resumes
 */
export const startResume = async (driver, reason, wake, continued) => {
  // Only tmux has a doctor, so nothing here would end its last episode.
  delete driver.runtime.guard.doctor;
  const pending = await driver.runtime.gatherPending();
  const prompt = await resumePromptFor(driver.runtime, {
    reason,
    continued,
    pending,
  });
  driver.startTurn(prompt, wake, { requests: pending.requests });
};

/**
 * A guard restart begins a new conversation.
 * @param {HeadlessDriver} driver - Active session
 * @param {string} provider - What it runs on
 * @param {string} reason - Why the guard gave up on the old one
 */
export const startFresh = async (driver, provider, reason) => {
  const { runtime } = driver;
  await runtime.kvDelete(headlessSessionKey(runtime, provider));
  await runtime.logRestart(reason, 'guard');
  const why = `the guard started a fresh session (${reason})`;
  await startResume(driver, why, 'restart', false);
};

/**
 * @param {HeadlessDriver} driver - Active session
 * @param {Extract<GuardAction,{type:'nudge'|'heartbeat'}>} action - Wake to deliver
 * @param {GuardState} planned - Guard state after delivery
 */
export const startWake = (driver, action, planned) => {
  const { runtime } = driver;
  const nudge = action.type === 'nudge';
  const prompt = nudge ? wakePrompt([action.text]) : action.text;
  const refs = nudge ? action.approvalRefs : [];
  const probe = usageProbe(runtime, nudge ? action.usageRetry : undefined);
  /** Only the attempt cooldown survives an unconfirmed turn. */
  const onSubmit = () => {
    if (nudge) {
      runtime.guard.lastBatchAt = runtime.clock.now();
    }
    probe?.();
  };
  /** Settle the guard only after confirmed completion. */
  const onSuccess = async () => {
    const leading = await runtime.stillLeader('recording a headless wake');
    if (!leading) {
      return;
    }
    runtime.guard = { ...planned, usageLimit: runtime.guard.usageLimit };
    await runtime.logNudge({
      reason: nudge ? 'work' : 'heartbeat',
      jobIds: nudge ? action.jobIds : [],
    });
  };
  driver.startTurn(prompt, action.type, {
    refs,
    requests: nudge ? action.requests : undefined,
    onSubmit,
    onSuccess,
  });
};

/**
 * Rebuild a queued no-text wake against the revisions actually delivered.
 * @param {WakeMessage} message - Stored message
 * @param {PendingWork} pending - Current queue
 * @returns {string}
 * Updated text for a manual nudge, or the original queued text.
 */
const queuedLine = (message, pending) =>
  message.reason === 'manual' && message.by
    ? nudgeLine({ by: message.by }, pending)
    : message.line;

/**
 * @param {HeadlessDriver} driver - Active session
 * @returns {Promise<boolean>} Whether a queued turn started preparation
 */
export const deliverQueued = async driver => {
  const { runtime, queuedRetryAt } = driver;
  if (holdsWakes(runtime.guard.usageLimit, runtime.clock.now())) {
    return false;
  }
  const queued = await pendingMessages(runtime);
  const now = runtime.clock.now();
  const keys = new Set(queued.map(({ key }) => key));
  for (const key of queuedRetryAt.keys()) {
    if (!keys.has(key)) {
      queuedRetryAt.delete(key);
    }
  }
  const messages = queued.filter(({ key }) => !queuedRetryAt.has(key));
  if (!messages.length) {
    const retry = queued.find(
      ({ key }) => (queuedRetryAt.get(key) ?? Infinity) <= now
    );
    if (retry) {
      messages.push(retry);
    }
  }
  if (!messages.length) {
    return false;
  }
  const manual = messages.length === 1 && messages[0].by;
  const pending = await runtime.gatherPending();
  const { requests } = pending;
  const body = messages.map(item => queuedLine(item, pending)).join('\n\n');
  const text =
    manual && messages[0].reason === 'manual'
      ? body
      : withRequestWake(requests, body);
  const prompt = manual ? text : wakePrompt([text]);
  /** A failed batch is retried one entry at a time after a pause. */
  const onFailure = () => {
    for (const { key } of messages) {
      queuedRetryAt.set(key, runtime.clock.now() + QUEUED_RETRY_MS);
    }
  };
  /** Remove each accepted entry independently. */
  const onSuccess = async () => {
    for (const message of messages) {
      await acknowledgeMessage(runtime, message);
    }
  };
  return driver.startTurn(prompt, manual ? 'manual' : 'event', {
    requests,
    onSuccess,
    onFailure,
    /**
     * Preparation can outlive a request in the batch.
     *
     * @returns {Promise<boolean>}
     * Whether the prepared batch can still be submitted.
     */
    async valid() {
      for (const message of messages) {
        const current = await currentMessage(runtime, message);
        if (!current) {
          return false;
        }
      }
      return true;
    },
  });
};

/**
 * A manual restart can switch modes before the headless debounce expires.
 * @param {TmuxDriver} driver - Active session
 * @param {Extract<GuardAction,{type:'queued'}>} [retry] - Guard-approved recovery
 * @returns {Promise<boolean>}
 * Whether the queue yielded a delivery outcome beyond deferral.
 */
export const deliverQueuedToPane = async (driver, retry) => {
  const { runtime } = driver;
  if (
    runtime.guard.usageLimit ||
    (!retry && (runtime.guard.submission || runtime.guard.outstanding))
  ) {
    return false;
  }
  const messages = await pendingMessages(runtime);
  const message = retry
    ? messages.find(item => item.key === retry.messageKey)
    : messages.find(item => !driver.unconfirmed.has(item.key));
  if (!message) {
    return false;
  }
  /** Settle only this durable entry, even when more work arrived meanwhile. */
  const onReply = async () => {
    runtime.guard.submission = null;
    runtime.guard.wakeReason = null;
    await acknowledgeMessage(runtime, message);
  };
  const pending = await runtime.gatherPending();
  const { requests } = pending;
  const text =
    message.reason === 'manual'
      ? queuedLine(message, pending)
      : withRequestWake(requests, message.line);
  const delivery = await driver.typeLine(text, {
    kind: 'queued',
    /**
     * Recheck the wait before typing and each Enter.
     *
     * @returns {Promise<boolean>}
     * Whether the wake still addresses current work.
     */
    valid: () => currentMessage(runtime, message),
    requests,
    messageKey: message.key,
    manual: message.receipt
      ? { by: message.by ?? '', receipt: message.receipt }
      : undefined,
    recover: retry?.recover,
    onReply,
  });
  if (delivery === 'sent') {
    await onReply();
  }
  return delivery !== 'deferred';
};

/**
 * Leave delivery receipts provisional until the turn succeeds.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {PaneObservation} observation - Last turn
 * @returns {Promise<GuardResult>}
 * The updated guard state and actions for this headless observation.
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
 * @param {PendingWork['requests']} requests - Delivered requests
 */
export const acknowledgeDecisions = async (runtime, refs, requests) => {
  if (!refs.length && !requests.length) {
    return;
  }
  const leading = await runtime.stillLeader('recording headless approvals');
  if (leading) {
    await runtime.services.requests.recordWake(requests);
    await recordAnswers(runtime, refs);
  }
};

/**
 * Settle a completed headless turn: file a decision it left as a question, then
 * record what it received.
 * @param {OrchestratorRuntime} runtime - Active session
 * @param {{refs: string[], requests: PendingWork['requests']}} receipt - Delivered decisions and requests
 * @param {string} text - The turn's assistant text
 */
export const completeTurn = async (runtime, { refs, requests }, text) => {
  await detectHeadlessDecision(runtime, text);
  await acknowledgeDecisions(runtime, refs, requests);
};
