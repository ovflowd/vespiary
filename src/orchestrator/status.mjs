import { chatViewOf } from './chat-view.mjs';
import { PANE_VIEW_LINES } from './constants.mjs';
import { usageLimitedOf } from './guard.mjs';
import { statusTarget } from './instances.mjs';
import { maskedCapture, viewableCapture } from './pane.mjs';

/** @import { Orchestrator } from './controller.mjs' */
/** @import { ObservedWindow } from '#providers/types.d.ts' */

/**
 * The usage windows last seen for the session's account, or for the
 * provider's own login.
 *
 * @param {Orchestrator} controller - Session owner
 * @param {string} provider - The provider the settings select
 * @returns {Promise<ObservedWindow[]>} The windows
 */
async function usageWindowsFor(controller, provider) {
  const session = controller.runtime.session;
  const record = await controller.runtime.services.usageWindows.get({
    provider: session?.provider ?? provider,
    accountId: session?.accountId ?? null,
  });

  return record?.windows ?? [];
}

/**
 * The orchestrator's status for the API.
 *
 * @param {Orchestrator} controller - Session owner
 */
export async function statusOf(controller) {
  const { runtime } = controller;
  const settings = await runtime.orchestratorSettings();
  const { session, lastObservation, guard } = runtime;
  const { lastTurn } = controller.headless;
  const usageWindows = await usageWindowsFor(controller, settings.provider);

  const usageToday = await runtime.usageToday();

  const doctor =
    settings.enabled &&
    !runtime.manualStop &&
    (session?.mode ?? settings.mode) === 'tmux'
      ? controller.doctor.status
      : null;
  return {
    doctor,
    stuck: doctor?.stuck ?? null,
    id: controller.id,
    state: runtime.state,
    since: runtime.stateSince,
    active: runtime.active,
    leader: controller.ctx.isLeader(),
    node: runtime.nodeId,
    enabled: settings.enabled,
    stoppedManually: runtime.manualStop,
    ...statusTarget(settings, session),
    session: session ? { ...session } : null,
    busy: lastObservation.busy,
    dialog: lastObservation.dialog,
    screen: lastObservation.screen,
    idleSec: Math.round(lastObservation.idleMs / 1000),
    pending: lastObservation.pending,
    wakeReason: guard.wakeReason,
    lastNudgeAt: guard.lastNudgeAt || null,
    lastHeartbeatAt: guard.lastHeartbeatAt || null,
    lastRestartAt: guard.lastRestartAt || null,
    nudgesInRow: guard.nudgesInRow,
    usageLimited: usageLimitedOf(guard.usageLimit),
    usageWindows,
    error: controller.probe.error ?? runtime.lastError,
    ...(lastTurn && {
      lastTurn: {
        at: lastTurn.at,
        exitCode: lastTurn.exitCode,
        error: lastTurn.error,
      },
    }),
    attach: {
      socket: controller.tmux.socket,
      session: controller.tmux.session,
    },
    usageToday,
    claims: controller.coordinator.load(controller.id),
  };
}

/**
 * The session's terminal (tmux) or the last turn's text (headless); once a
 * tmux session has ended, what it showed when it exited. The chat view
 * leaves out the CLI's input box and what it shows around it.
 *
 * @param {Orchestrator} controller - Session owner
 * @param {{ lines?: number, ansi?: boolean, view?: 'raw' | 'chat' }} [options] - How many
 * lines of the terminal, and whether to keep only the conversation
 * @returns {Promise<{ text: string, columns?: number, mode: 'tmux' | 'headless' }>} The text
 */
export async function paneOf(
  controller,
  { lines = PANE_VIEW_LINES, ansi, view } = {}
) {
  const settings = await controller.runtime.activeSettings();
  if (settings.mode === 'headless') {
    return { text: controller.headless.lastTurn?.text ?? '', mode: 'headless' };
  }

  const state = await controller.tmux.paneState();
  let { text, provider } = controller.tmuxDriver.exitSnapshot();
  if (state) {
    text = await maskedCapture(controller.tmux, lines, ansi);
    if (ansi) {
      return { text, columns: state.columns, mode: 'tmux' };
    }
    text = viewableCapture(text);
    provider = controller.runtime.session?.provider ?? null;
  }

  if (view === 'chat') {
    text = chatViewOf(text, provider, controller.runtime.getProvider);
  }

  return { text, mode: 'tmux' };
}
