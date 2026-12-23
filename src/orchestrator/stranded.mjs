/** Whether a fallback can start, and when the first provider can again. */

import { inRotation } from '#services/account-selection.mjs';

import { resolveLogin } from './cli-login.mjs';
import { alternateSettings, providerChain } from './provider-route.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { Orchestrator } from './controller.mjs' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */
/** @import { Alternate } from './failover-types.d.ts' */
/** @import { Policy, Provider } from './provider-route.mjs' */

/** Holds that end at a known reset. */
const LIMITED = /(?:usage limited|out of quota)$/;

/**
 * How a fallback may run. Without a prompt it can read, Vespiary could neither
 * wake a terminal nor tell whether it holds a draft, so the orchestrator could
 * never move back. Some logins work only for headless turns.
 * @param {OrchestratorRuntime} runtime - Session owner
 * @param {Policy} settings - Configured orchestrator
 * @param {Provider} provider - Fallback
 * @returns {Policy['mode'][]} The modes to try, in order
 */
const modesOf = (runtime, { mode }, provider) =>
  mode === 'tmux' && runtime.getProvider(provider).paneHints.composer
    ? ['tmux', 'headless']
    : ['headless'];

/**
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {Provider} provider - Fallback
 * @param {Account} account - One of its accounts
 * @returns {Promise<Alternate | null>} How it runs there, null when its CLI
 * cannot start
 */
export const launchable = async (
  { runtime, setup },
  all,
  provider,
  account
) => {
  for (const mode of modesOf(runtime, all.orchestrator, provider)) {
    const alternate = { provider, mode, account: account.id };
    const orchestrator = alternateSettings(all.orchestrator, alternate);
    const runs = await setup.canLaunch({ ...all, orchestrator }, account);
    if (runs) {
      return alternate;
    }
  }
  return null;
};

/**
 * When the limits of a provider let it run again. One that something else keeps
 * from running, such as a missing CLI, does not come back with its reset.
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {Provider} provider - Its own or a fallback
 * @returns {Promise<number[]>} The resets, one per account of a fallback
 */
const resetsOf = async (controller, all, provider) => {
  const { runtime } = controller;
  const { orchestrator, providers } = all;
  if (!providers[provider].enabled) {
    return [];
  }
  if (provider === orchestrator.provider) {
    const { reason = '', until } = await resolveLogin(runtime, orchestrator);
    return until && LIMITED.test(reason) ? [until] : [];
  }
  const { accounts } = runtime.services;
  const held = runtime.route.holds[provider]?.until ?? 0;
  const enabled = await accounts.list({ provider, enabled: true });
  const resets = [];
  for (const account of enabled.filter(inRotation)) {
    const pinned = account.id;
    const { reason = '', until } = await accounts.resolve(provider, { pinned });
    if (!until || !LIMITED.test(reason)) {
      continue;
    }
    const reviewed = await accounts.ready(provider, pinned, false);
    const alternate = await launchable(controller, all, provider, account);
    if (reviewed && alternate) {
      resets.push(Math.max(until, held));
    }
  }
  return resets;
};

/**
 * With nowhere to go it waits for the first limit to reset, and whoever writes
 * meanwhile hears so, as in any pause.
 * @param {Orchestrator} controller - Session owner
 * @param {Settings} all - Settings of this orchestrator
 * @param {string} [text] - Why the last fallback ended
 * @returns {Promise<OrchestratorRuntime['guard']['usageLimit']>} The pause, null
 * when it waits for something else
 */
export const strandedPause = async (controller, all, text = '') => {
  const { runtime } = controller;
  const last = await runtime.activeSettings();
  const resets = [];
  for (const provider of providerChain(all.orchestrator)) {
    const found = await resetsOf(controller, all, provider);
    resets.push(...found);
  }
  return resets.length
    ? {
        text,
        resetsAt: Math.min(...resets),
        since: runtime.clock.now(),
        login: { provider: last.provider, accountId: last.account },
        retriedFor: null,
        busyTicks: 0,
      }
    : null;
};
