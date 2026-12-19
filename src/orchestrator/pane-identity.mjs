/** @import {OrchestratorRuntime} from './runtime.mjs' */
/** @import {Orchestrator} from './controller.mjs' */
/** @param {OrchestratorRuntime} runtime - Active session */
export const saveRoute = async runtime => {
  await runtime.kvSet(`route:${runtime.nodeId}`, {
    provider: runtime.alternate,
    account: runtime.alternateAccount,
    sessionId: runtime.conversation,
    since: runtime.since,
    dwellStart: runtime.since,
    reason: runtime.moveReason,
    handoff: runtime.handoff,
    unavailable: [...runtime.unavailableUntil],
  });
};
/** @import {TmuxDriver} from './tmux-driver.mjs' */
/**
 * @param {TmuxDriver} driver - Just launched
 * @param {string} provider - Provider name
 * @param {string|null} accountId - Selected account
 */
export const recordPane = async ({ runtime, tmux }, provider, accountId) => {
  const pane = await tmux.paneState();
  runtime.conversation = pane?.identity ?? tmux.session;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    accountId,
    session: runtime.conversation,
  });
  await saveRoute(runtime);
};
/**
 * @param {TmuxDriver} driver - Recovering session
 * @param {import('./types.d.ts').PaneState} pane - Live pane
 */
export const matchesPane = async ({ runtime, tmux }, pane) => {
  const identity = await runtime.kvGet(`pane:${runtime.nodeId}`);
  const settings = await runtime.orchestratorSettings();
  if (identity) {
    return identity.provider === settings.provider;
  }
  const providers = await runtime.services.settings.get('providers');
  const ids = Object.keys(providers);
  const command = pane.command?.split('/').at(-1);
  const named = ids.filter(id => tmux.session.split(/[-_.]/).includes(id));
  const provider =
    ids.find(id => id === command) ??
    (named.length === 1 ? named[0] : undefined) ??
    (!settings.instances.length && !runtime.alternate
      ? settings.provider
      : undefined);
  if (provider !== settings.provider) {
    if (!runtime.legacyAlerted) {
      await runtime.alert(
        'orchestrator.legacy',
        'warn',
        `Cannot confirm the provider of ${tmux.session}. Please restart it deliberately.`
      );
      runtime.legacyAlerted = true;
    }
    return null;
  }
  runtime.conversation = pane.identity ?? tmux.session;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    legacy: true,
    accountId: settings.account,
    session: runtime.conversation,
  });
  await saveRoute(runtime);
  return true;
};

/** @param {Orchestrator} controller - Recover a live pane before considering a move */
export const recoverPane = async controller => {
  const { runtime } = controller;
  if (!runtime.session) {
    const pane = await controller.tmux.paneState();
    if (pane && !pane.dead) {
      const match = await matchesPane(controller.tmuxDriver, pane);
      if (match === null) {
        return true;
      }
      if (match) {
        return false;
      }
    }
  }
};

/** @param {OrchestratorRuntime} runtime - Keep an old pane idle if its hooks cannot be confirmed */
export const holdLegacyPane = async runtime => {
  const pane = await runtime.kvGet(`pane:${runtime.nodeId}`);
  if (pane?.legacy) {
    if (!runtime.legacyAlerted) {
      await runtime.alert(
        'orchestrator.legacy',
        'warn',
        'Cannot confirm the running session has current hooks. Please restart it deliberately.'
      );
      runtime.legacyAlerted = true;
    }
    return true;
  }
  return false;
};
