import { PROVIDER_IDS } from '#config/constants.mjs';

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
  runtime.conversation = pane?.identity ?? null;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    accountId,
    session: runtime.conversation,
  });
  await saveRoute(runtime);
};
/**
 * @param {OrchestratorRuntime} runtime - Restored route
 * @param {{session:string,accountId:string|null,provider:string}} recorded - Saved identity
 * @param {{session?:string,accountId:string|null,provider:string}} expected - Live pane and configured account
 */
const matchesRecorded = (runtime, recorded, expected) =>
  Boolean(expected.session) &&
  recorded?.provider === expected.provider &&
  recorded.session === expected.session &&
  recorded.accountId === expected.accountId &&
  (!runtime.alternate ||
    (runtime.conversation === recorded.session &&
      runtime.alternateAccount === recorded.accountId));

/**
 * @param {TmuxDriver} driver - Recovering session
 * @param {import('./types.d.ts').PaneState} pane - Live pane
 */
export const matchesPane = async ({ runtime, tmux }, pane) => {
  const identity = await runtime.kvGet(`pane:${runtime.nodeId}`);
  const settings = await runtime.orchestratorSettings();
  const started = await runtime.kvGet(
    `started:${runtime.nodeId}:${settings.provider}`
  );
  const accountId = started?.accountId ?? null;
  if (settings.account && settings.account !== accountId) {
    return false;
  }
  const command = pane.command?.split('/').at(-1);
  const provider = PROVIDER_IDS.find(id => id === command);
  if (identity !== undefined) {
    return (
      (!provider || provider === settings.provider) &&
      matchesRecorded(runtime, identity, {
        session: pane.identity,
        provider: settings.provider,
        accountId,
      })
    );
  }
  if (!pane.identity || provider !== settings.provider) {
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
  runtime.conversation = pane.identity;
  await runtime.kvSet(`pane:${runtime.nodeId}`, {
    provider,
    legacy: true,
    accountId,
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
