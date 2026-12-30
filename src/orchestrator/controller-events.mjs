import { can } from '#access/index.mjs';
import { GATE_OWNER_KIND } from '#services/constants.mjs';
import { isDecision } from '#services/decision-input.mjs';

import { startsOn } from './cli-login.mjs';
import { FINISHED_JOB_EVENTS, WATCHED_SECTIONS } from './constants.mjs';
import { orchestratorOfActor } from './instances.mjs';
import {
  ownerChatMessage,
  teamChangedText,
  validDecision,
  withRequestWake,
} from './messages.mjs';
import { currentOwnerRequest, queueMessage } from './wake-events.mjs';
import { requestKey } from './wake.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { HeadlessDriver } from './headless-driver.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { SessionSetup } from './setup.mjs' */
/** @import { TmuxDriver } from './tmux/driver.mjs' */
/** @import { InstructionsRefresh, Tmux } from './types.d.ts' */

/**
 * @typedef {object} Wiring
 * @property {OrchestratorRuntime} runtime - The shared runtime
 * @property {SessionSetup} setup - Prepares sessions
 * @property {Tmux} tmux - The tmux session
 * @property {TmuxDriver} tmuxDriver - The tmux driver
 * @property {HeadlessDriver} headless - The headless driver
 * @property {() => Promise<void>} stopCurrent - Ends the running session or
 * turn; called as a method
 * @property {() => Promise<void>} tick - One guard pass; called as a method
 */

/**
 * Deliver owner chat under the same lock as session changes.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {{id:string, revision?:number}} request - The request the message became
 * @param {string} line - The line to type
 * @returns {Promise<void>}
 */
const deliverOwnerLine = async (
  { runtime, tmux, tmuxDriver, headless },
  request,
  line
) => {
  await runtime.serial(async () => {
    if (!runtime.active || !runtime.session) {
      return;
    }

    if (runtime.session.mode === 'headless') {
      await queueMessage(runtime, { line, request: requestKey(request) });
      headless.wake();
      return;
    }
    const alive = await tmux.hasSession();
    if (!alive) {
      return;
    }

    /** Record the request revision that actually reached the provider. */
    const onReply = async () => {
      runtime.guard.deliveredAt[requestKey(request)] = runtime.clock.now();
    };
    const { requests } = await runtime.gatherPending();
    const delivery = await tmuxDriver.typeLine(
      withRequestWake(requests, line),
      {
        kind: 'direct',
        /**
         * Recheck this wait even on a delayed Enter.
         *
         * @returns {Promise<boolean>}
         * Whether this request revision still needs the owner line.
         */
        valid: () => currentOwnerRequest(runtime, requestKey(request)),
        requests,
        onReply,
      }
    );
    const typed = delivery === 'sent';
    if (typed) {
      await onReply();
    }
    runtime.log.info(
      { requestId: request.id, typed },
      typed
        ? 'owner message typed in'
        : 'dialog open: owner message left as a request'
    );
  });
};

/**
 * A new request: the owner's own chat messages are typed into a tmux session
 * (or wake a headless one). The tmux guard picks up other requests on its tick,
 * messages the owner only forwarded too.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {VespiaryEvent} event - The `request.posted` event
 * @returns {Promise<void>}
 */
const onRequestPosted = async (wiring, event) => {
  const { runtime, headless } = wiring;
  const { services } = runtime;
  const { data } = event;
  if (data.pending === false || typeof data.requestId !== 'string') {
    return;
  }

  // Each orchestrator hears every request; only the one it goes to acts.
  const mine = await runtime.coordinator.owns(
    runtime.id,
    'request',
    data.requestId
  );
  if (!mine) {
    return;
  }

  if (
    data.source !== 'chat' ||
    typeof data.personId !== 'string' ||
    data.forwarded === true
  ) {
    headless.wake();

    return;
  }

  const person = await services.people.get(data.personId).catch(() => null);
  const request = await services.requests.get(data.requestId);
  if (!person || !can(person, 'decision.authorize')) {
    headless.wake();

    return;
  }

  const messaging = await services.settings.get('messaging');
  const channel = messaging.channels.find(
    candidate => candidate.id === request.channelId
  );
  const line = ownerChatMessage({
    requestId: request.id,
    name: person.name,
    platform: channel?.platform ?? 'chat',
    dm: request.chatKind === 'dm',
    text: request.text,
  });
  await deliverOwnerLine(wiring, request, line);
};

/**
 * An approval the orchestrator asked for was decided or expired: it joins the
 * waiting work.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {VespiaryEvent} event - The `approval.decided` or `approval.expired`
 * event
 * @returns {Promise<void>}
 */
const onApproval = async ({ runtime, headless }, event) => {
  const { kind, ref } = event.data;

  // The gate's own questions hold the call until they are answered.
  if (kind === 'gate' || kind === GATE_OWNER_KIND || typeof ref !== 'string') {
    return;
  }

  const approval = await runtime.services.approvals.get(ref);
  if (
    !validDecision(approval) ||
    approval.requestedBy !== runtime.identity.actor
  ) {
    return;
  }

  if (isDecision(approval)) {
    headless.wake();
    return;
  }

  runtime.decidedApprovals.set(approval.ref, {
    ref: approval.ref,
    state: approval.state,
    summary: approval.summary,
  });
  headless.wake();
};

/**
 * A job finished: a headless orchestrator wakes for its result.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {VespiaryEvent} event - A `job.*` event
 * @returns {Promise<void>}
 */
const onJobFinished = async ({ runtime, headless }, event) => {
  if (!FINISHED_JOB_EVENTS.has(event.type)) {
    return;
  }

  const id = String(
    typeof event.data.jobId === 'string' ? event.data.jobId : event.subjectId
  );
  const { coordinator } = runtime;
  if (coordinator.ids().length > 1) {
    // A job's result goes back to the orchestrator that queued it.
    const job = await runtime.services.jobs.get(id);
    const mine = await coordinator.owns(runtime.id, 'job', id, {
      preferred: orchestratorOfActor(job.createdBy),
    });
    if (!mine) {
      return;
    }
  }

  headless.wake();
};

/**
 * Types into a running tmux session that the orchestrators beside it changed.
 * A headless turn reads the instructions afresh each time and needs no
 * notice; a session that is gone reads them when it starts again.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {InstructionsRefresh} team - What the instructions now name
 * @returns {Promise<void>}
 */
const tellTeamChanged = async ({ runtime, tmux, tmuxDriver }, team) => {
  const alive = await tmux.hasSession();
  if (!alive) {
    return;
  }

  const { requests } = await runtime.gatherPending();
  const delivery = await tmuxDriver.typeLine(
    withRequestWake(requests, teamChangedText(team)),
    { kind: 'direct', requests }
  );
  const typed = delivery === 'sent';
  runtime.log.info(
    { peers: team.peers, typed },
    typed
      ? 'told the session the orchestrators changed'
      : 'dialog open: the session reads the new orchestrators on its next start'
  );
};

/**
 * Refreshes the instructions after a settings change, leaving launch options
 * pending until the next start.
 *
 * @param {Wiring} wiring - The controller's parts
 * @returns {Promise<void>}
 */
const applySettings = async wiring => {
  const { runtime, setup } = wiring;
  if (!runtime.active) {
    return;
  }

  const settings = await runtime.orchestratorSettings();
  /** @type {InstructionsRefresh | null} */
  let refreshed = null;
  try {
    refreshed = await setup.refreshInstructions();
  } catch (error) {
    runtime.log.warn(
      { err: error },
      'could not refresh the orchestrator instructions'
    );
  }

  const session = runtime.session;
  if (!session) {
    return;
  }

  if (!settings.enabled) {
    await wiring.stopCurrent();
    await runtime.setState('stopped', { reason: 'disabled in the settings' });

    return;
  }

  if (refreshed?.teamChanged && session.mode === 'tmux') {
    await tellTeamChanged(wiring, refreshed);
  }
};

/**
 * A settings change: sections the orchestrator depends on refresh its
 * instructions and may restart it.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {VespiaryEvent} event - The `settings.changed` event
 * @returns {Promise<void>}
 */
const onSettings = async (wiring, event) => {
  if (!WATCHED_SECTIONS.has(String(event.data.section))) {
    return;
  }

  try {
    await wiring.runtime.serial(() => applySettings(wiring));
  } catch (error) {
    wiring.runtime.log.error(
      { err: error },
      'could not apply orchestrator settings'
    );
  }
};

/**
 * An account can be used now, such as after a sign-in in the dashboard: an
 * orchestrator that waits for it does its next guard pass at once.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {string} accountId - The account
 * @returns {Promise<void>}
 */
const onAccountUsable = async (wiring, accountId) => {
  const { runtime, tmuxDriver } = wiring;
  try {
    const waits = await runtime.serial(async () => {
      const starts = await startsOn(runtime, accountId);
      if (starts) {
        runtime.signIn.signedIn = accountId;
      }
      if (starts && !runtime.session) {
        await tmuxDriver.starts.reset('Its account was signed in');
      }

      return starts;
    });
    if (waits) {
      await wiring.tick();
    }
  } catch (error) {
    runtime.log.warn({ err: error }, 'could not start on a signed-in account');
  }
};

/**
 * Runs an event handler while the controller is active, logging its failure.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {(wiring: Wiring, event: VespiaryEvent) => unknown} handler - The
 * handler
 * @param {VespiaryEvent} event - The event
 * @returns {Promise<void>}
 */
const handle = async (wiring, handler, event) => {
  try {
    await handler(wiring, event);
  } catch (error) {
    wiring.runtime.log.warn(
      { err: error, type: event.type },
      'orchestrator event handler failed'
    );
  }
};

/**
 * A request someone reopened wakes a headless orchestrator that handles it.
 *
 * @param {Wiring} wiring - The controller's parts
 * @param {VespiaryEvent} event - The `request.reopened` event
 * @returns {Promise<void>}
 */
const onRequestReopened = async (wiring, event) => {
  const { runtime, headless } = wiring;
  const { requestId } = event.data;
  if (typeof requestId !== 'string' || event.data.waitingOn === 'human') {
    return;
  }

  const mine = await runtime.coordinator.owns(runtime.id, 'request', requestId);
  if (mine) {
    headless.wake();
  }
};

/**
 * Follows the events the orchestrator reacts to.
 *
 * @param {Wiring} wiring - The controller's parts
 * @returns {(() => void)[]} Unsubscribes each handler
 */
export const subscribeEvents = wiring => {
  const { events, services } = wiring.runtime.ctx;
  /**
   * Wraps a handler so it runs only while the controller is active.
   *
   * @param {(wiring: Wiring, event: VespiaryEvent) => unknown} handler - The
   * handler
   * @returns {(event: VespiaryEvent) => void} The listener
   */
  const guarded = handler => event => {
    if (wiring.runtime.active) {
      void handle(wiring, handler, event);
    }
  };

  return [
    events.on('request.posted', guarded(onRequestPosted)),
    events.on('request.reopened', guarded(onRequestReopened)),
    events.on('approval.decided', guarded(onApproval)),
    events.on('approval.expired', guarded(onApproval)),
    events.on('job.*', guarded(onJobFinished)),
    events.on('settings.changed', guarded(onSettings)),
    services.accounts.onUsable(id => void onAccountUsable(wiring, id)),
  ];
};
