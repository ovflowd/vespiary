import { jobTotal, ownJobCapacity } from '#executor/capacity.mjs';
import { signedOut } from '#services/account-selection.mjs';
import { runsProviderJobs } from '#services/nodes.mjs';

import { detectorOf } from './detector.mjs';
import { loginNeeded } from './login.mjs';
import { primaryNotes } from './primary-accounts.mjs';

/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Settings } from '#config/types.d.ts' */
/** @import { DetectResult, Detector } from './types.d.ts' */

/**
 * One agent CLI of a node, as its heartbeat tells it: no paths, no error text
 * and nothing of its accounts.
 *
 * @typedef {object} AgentEntry
 * @property {string} id - The provider
 * @property {boolean} enabled - Whether the node's settings have it on
 * @property {{ installed: boolean, version?: string, authenticated?: boolean }} detected
 * Whether the CLI is there, and whether its jobs would find a login
 * @property {{ needed: boolean }} login - Whether a missing login matters
 */

/** The providers with a CLI of their own to report. */
const REPORTED = ['claude', 'codex', 'opencode', 'grok', 'copilot'];

const VERSION_CHARS = 40;

/**
 * @typedef {object} Scan
 * @property {AgentEntry[]} [agents] - What the last finished scan found
 * @property {Promise<void>} [running] - The scan under way
 */

/** @type {WeakMap<ModuleContext['config'], Scan>} */
const scans = new WeakMap();

/**
 * Whether a run would find an account's login, by its files. A login that
 * cannot be looked at counts as missing.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {Account} account - The account
 * @returns {Promise<boolean>} True when it is signed in
 */
const signedIn = async (home, account) => {
  try {
    const out = await signedOut(home, account);

    return !out;
  } catch {
    return false;
  }
};

/**
 * Whether this node's jobs of a provider would find a login, by the rule that
 * picks their account: the enabled accounts where there are any, none while
 * the primary's are all switched off, else the CLI's own login.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {{ detected: DetectResult, accounts: Account[], fromPrimary: Map<string, unknown> }} found
 * The CLI, the provider's accounts and those a primary gave
 * @returns {Promise<boolean | undefined>} Undefined when nobody can tell
 */
const authenticatedOf = async (home, { detected, accounts, fromPrimary }) => {
  if (!detected.installed) {
    return undefined;
  }

  const used = accounts.some(
    account => account.enabled || fromPrimary.has(account.id)
  );

  if (!used) {
    return detected.authenticated;
  }

  for (const account of accounts.filter(item => item.enabled)) {
    const found = await signedIn(home, account);

    if (found) {
      return true;
    }
  }

  return false;
};

/**
 * @param {ModuleContext} ctx - The node
 * @param {Detector} detector - Its CLI detector
 * @returns {Promise<AgentEntry[]>} The CLIs that can run jobs on its platform
 */
const look = async (ctx, detector) => {
  const providers = /** @type {Settings['providers']} */ (
    await ctx.services.settings.get('providers')
  );
  const accounts = await ctx.services.accounts.list();
  const fromPrimary = await primaryNotes(ctx.services);
  const jobCapacity = await ownJobCapacity(ctx);
  const capacity = jobTotal(jobCapacity) ?? 0;
  const { mode } = ctx.config.cluster;

  /**
   * @param {keyof Settings['providers']} id - The provider
   * @returns {Promise<AgentEntry>} Its CLI here
   */
  const entryOf = async id => {
    const detected = await detector.detect(id, providers);
    const authenticated = await authenticatedOf(ctx.paths.home, {
      detected,
      accounts: accounts.filter(account => account.provider === id),
      fromPrimary,
    });
    const enabled = providers[id]?.enabled !== false;

    return {
      id,
      enabled,
      detected: {
        installed: detected.installed,
        version: detected.version?.slice(0, VERSION_CHARS),
        authenticated,
      },
      login: {
        needed:
          enabled &&
          loginNeeded({ mode, capacity, provider: id, orchestrates: false }),
      },
    };
  };

  const ids = /** @type {(keyof Settings['providers'])[]} */ (
    REPORTED.filter(id => runsProviderJobs(process.platform, id))
  );
  const entries = await Promise.all(ids.map(entryOf));

  return entries;
};

/**
 * @param {ModuleContext} ctx - The node
 * @param {Scan} scan - Where the result is kept
 * @returns {Promise<void>}
 */
const refresh = async (ctx, scan) => {
  try {
    const detector = detectorOf(ctx);
    if (detector) {
      const agents = await look(ctx, detector);
      Object.assign(scan, { agents });
    }
  } catch (error) {
    Object.assign(scan, { agents: undefined });
    ctx.log.debug({ err: error }, 'could not look at the agent CLIs to report');
  } finally {
    Object.assign(scan, { running: undefined });
  }
};

/**
 * What a node's heartbeat says of its agent CLIs. A slow CLI must not make the
 * node look dead, so this answers with the last finished scan and starts the
 * next one in the background.
 *
 * @param {ModuleContext} ctx - The node
 * @returns {{ agents?: AgentEntry[] }} Nothing until the first scan is done
 */
export const agentStats = ctx => {
  const scan = scans.get(ctx.config) ?? {};
  scans.set(ctx.config, scan);
  scan.running ??= refresh(ctx, scan);

  return scan.agents ? { agents: scan.agents } : {};
};
