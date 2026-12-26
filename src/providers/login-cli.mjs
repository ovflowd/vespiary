import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { which } from '#cli/system.mjs';
import { missingCliMessage } from '#core/cli-missing.mjs';
import { invalid, unavailable } from '#core/errors.mjs';
import { minimalEnv } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';

import { accountHome } from './accounts.mjs';
import { ACCOUNT_HOME_MODE } from './constants.mjs';
import { secureLoginHome } from './login-home.mjs';
import { getProvider } from './registry.mjs';

/** @import { Account } from '#services/types.d.ts' */
/**
 * @import {
 *   LoginFlow,
 *   LoginTerminal,
 *   LoginVerification,
 *   ProviderAdapter,
 * } from './types.d.ts'
 */
/** @import { LoginSessionsDeps } from './login-sessions.mjs' */

/**
 * The guided sign-ins an account can use: its provider's flows for its kind.
 *
 * @param {Account} account - The account
 * @returns {LoginFlow[]} The flows, the default first
 */
export const loginFlowsFor = account => {
  const adapter = getProvider(account.provider);

  return (adapter.login?.flows ?? []).filter(
    flow => flow.authKind === account.authKind
  );
};

/**
 * The flow a sign-in runs: the one asked for, or the account's default.
 *
 * @param {Account} account - The account
 * @param {string | undefined} method - The method asked for
 * @returns {LoginFlow} The flow
 */
export const pickFlow = (account, method) => {
  const adapter = getProvider(account.provider);
  const flows = loginFlowsFor(account);

  if (flows.length === 0) {
    if (account.authKind === 'api_key') {
      throw invalid(
        `account ${account.id} uses an API key: replace the key instead`
      );
    }

    throw invalid(
      adapter.login?.unguided ??
        `${adapter.label} has no guided sign-in for ${account.authKind} accounts`
    );
  }

  const flow = method ? flows.find(item => item.method === method) : flows[0];

  if (!flow) {
    throw invalid(
      `unknown sign-in method ${JSON.stringify(method)}: use ${flows.map(item => item.method).join(', ')}`
    );
  }

  return flow;
};

/**
 * The environment of a sign-in's CLI: the non-secret basics and the
 * account's home, nothing of the daemon's own credentials.
 *
 * @param {LoginSessionsDeps} deps - The daemon's environment
 * @param {ProviderAdapter} adapter - The provider
 * @param {string} home - The account's home
 * @returns {Record<string, string>} The environment
 */
const loginEnv = (deps, adapter, home) => ({
  LANG: 'C.UTF-8',
  ...minimalEnv(deps.env ?? process.env),
  TERM: 'xterm-256color',
  // Opens nothing on the node, even one with a desktop (DISPLAY never passes
  // through minimalEnv): the CLI prints the link, which the admin opens
  // wherever they are.
  BROWSER: 'true',
  ...adapter.credentialEnvFor('cli_login', null, home),
});

/**
 * Explains how to restore the default command.
 * @param {string} id - Provider
 * @returns {string} A repair instruction naming the affected provider setting.
 */
export const commandRepair = id =>
  `Fix providers.${id}.command on this node or reset it to ${id}.`;

/**
 * Resolve the configured CLI before preparing the login home.
 *
 * @param {LoginSessionsDeps} deps - Settings and environment
 * @param {ProviderAdapter} adapter - The provider
 * @returns {Promise<{command: string, found: string}>} Command and executable path
 */
const resolveCommand = async (deps, adapter) => {
  const providers = await deps.providers();
  const settings = /** @type {{ command?: string }} */ (
    providers[adapter.id] ?? {}
  );
  const command = settings.command ?? adapter.id;
  const found = await which(command, deps.env ?? process.env);
  if (!found) {
    if (command !== adapter.id) {
      throw unavailable(commandRepair(adapter.id));
    }
    throw unavailable(
      `${missingCliMessage(adapter.label, deps.node)}. Run vespiary install agents ${adapter.id}`
    );
  }
  return { command, found };
};

/**
 * Starts a flow's CLI in the account's home.
 *
 * @param {LoginSessionsDeps} deps - Settings and the terminal factory
 * @param {Account} account - The account
 * @param {LoginFlow} flow - The flow
 * @returns {Promise<{terminal:LoginTerminal,command:string}>} The running CLI
 */
export const startCli = async (deps, account, flow) => {
  const adapter = getProvider(account.provider);
  const { command, found } = await resolveCommand(deps, adapter);
  const home = accountHome(deps.home, account.id);
  let cwd = home;
  /** Removes only a temporary login home. */
  const cleanup = async () => {
    if (cwd !== home) {
      await rm(cwd, { recursive: true, force: true });
    }
  };

  try {
    const files = [
      ...adapter.loginFiles,
      flow.prepare ? 'settings.json' : 'config.toml',
    ];
    if (flow.tty) {
      await mkdir(home, { recursive: true, mode: ACCOUNT_HOME_MODE });
    } else {
      await secureLoginHome(home, files);
    }
    if (flow.prepare) {
      cwd = await mkdtemp(join(home, '.login-'));
    }
    const overrides = await flow.prepare?.(home, cwd);
    const terminal = await deps.terminals({
      name: `vespiary-login-${account.id}`,
      command,
      args: flow.args,
      env: { ...loginEnv(deps, adapter, cwd), ...overrides },
      cwd,
      tty: flow.tty,
    });

    if (flow.tty) {
      return { terminal, command: found };
    }
    return {
      command: found,
      terminal: {
        ...terminal,
        cleanup,
        /**
         * Checks the home after exit, before the account test.
         *
         * @param {LoginVerification} verification - Test before installing
         * @returns {Promise<void>}
         */
        async install(verification) {
          await secureLoginHome(home, files);
          if (flow.install) {
            const output = await terminal.read();
            await flow.install(home, cwd, output, verification);
          }
        },
      },
    };
  } catch (error) {
    await cleanup();
    const reason = /** @type {Error} */ (error).message;
    throw unavailable(
      `cannot start the ${adapter.label} sign-in: ${scrubText(reason)}`
    );
  }
};
