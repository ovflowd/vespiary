import { PROVIDER_IDS } from '#config/constants.mjs';
import { conflict } from '#core/errors.mjs';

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
  (!runtime.session ||
    (runtime.session.mode === 'tmux' &&
      runtime.session.provider === recorded.provider &&
      runtime.session.accountId === recorded.accountId &&
      runtime.conversation === recorded.session)) &&
  (!runtime.alternate ||
    (runtime.conversation === recorded.session &&
      runtime.alternateAccount === recorded.accountId));

/**
 * @param {TmuxDriver} driver - Recovering session
 * @param {import('./types.d.ts').PaneState|null} [snapshot] - Guard snapshot, omitted before input
 */
const matchesPane = async ({ runtime, tmux }, snapshot) => {
  const identity = await runtime.kvGet(`pane:${runtime.nodeId}`);
  const settings = await runtime.orchestratorSettings();
  const started = await runtime.kvGet(
    `started:${runtime.nodeId}:${settings.provider}`
  );
  const accountId = started?.accountId ?? null;
  if (settings.account && settings.account !== accountId) {
    return false;
  }
  // Read the target after all store lookups when about to send input.
  let pane = snapshot;
  if (!pane) {
    pane = await tmux.paneState();
  }
  if (!pane || pane.dead) {
    return false;
  }
  const command = String(pane.command).split('/').at(-1);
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
  if (runtime.session) {
    return false;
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

/**
 * @param {TmuxDriver} driver - Active session
 * @param {import('./types.d.ts').PaneState} [pane] - Guard snapshot
 */
const activePane = async (driver, pane) => {
  const { runtime } = driver;
  if (runtime.session) {
    const matches = await matchesPane(driver, pane);
    if (matches) {
      runtime.identityAlerted = false;
      return true;
    }
  }
  if (!runtime.identityAlerted) {
    await runtime.alert(
      'orchestrator.identity',
      'error',
      'Cannot confirm the running pane identity. Input stopped. Check the session before restarting.'
    );
    runtime.identityAlerted = true;
    await runtime.setState('failed', { reason: 'session identity mismatch' });
  }
  return false;
};

/** @param {TmuxDriver} driver - Recheck the target before each input */
export const requirePane = async driver => {
  const valid = await activePane(driver);
  if (!valid) {
    throw conflict('orchestrator pane identity mismatch');
  }
};

/**
 * @param {TmuxDriver} driver - Current or recovering session
 * @param {import('./types.d.ts').PaneState} pane - Live target
 */
export const validatePane = async (driver, pane) => {
  if (driver.runtime.session) {
    return activePane(driver, pane);
  }
  const matches = await matchesPane(driver, pane);
  if (matches) {
    driver.runtime.conversation = pane.identity ?? null;
  } else if (matches === false) {
    await driver.kill();
    await driver.launch({ reason: 'session identity mismatch', resume: false });
  }
  return matches;
};
