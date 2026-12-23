import { resolve } from 'node:path';

import { configLocation, loadPlainConfig } from '#config/bootstrap.mjs';
import { invalid } from '#core/errors.mjs';
import { readFileOrNull } from '#core/fs.mjs';
import { ownerOf } from '#core/owners.mjs';

import { SOCKET_UNIT } from './constants.mjs';
import { lookupAccount } from './service-account.mjs';
import { installedUnit, socketListenStream, unitPath } from './systemd.mjs';

/** @import { PlainConfig } from '#config/types.d.ts' */

/** Ports below this one can only be opened by root. */
const FIRST_USER_PORT = 1024;

/**
 * Refuses a port only root may open when the config that asks for it is not
 * root's, unless root names it in the environment or the installed socket unit
 * has it already.
 *
 * @param {PlainConfig} config - The config
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<void>}
 */
export const assertPort = async ({ configFile, listen, owner }, env) => {
  const stream = socketListenStream(listen);
  const named = env.VESPIARY_LISTEN || env.VESPIARY_LISTEN_PORT;

  if (!stream || !owner || named || listen.port >= FIRST_USER_PORT) {
    return;
  }

  const installed = await readFileOrNull(unitPath('system', env, SOCKET_UNIT));

  if (!installed?.split('\n').includes(`ListenStream=${stream}`)) {
    throw invalid(
      `${configFile} is not root's and asks for port ${listen.port}, which only root may open: to allow it, run this again with VESPIARY_LISTEN_PORT=${listen.port}`
    );
  }
};

/**
 * Who may own the config an installer reads: root, the owner of the data
 * directory, the account root named and the installed unit's.
 *
 * @param {string} home - The data directory
 * @param {(string | undefined)[]} users - The accounts, when known
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {Promise<number[]>} Their uids
 */
const configOwners = async (home, users, env) => {
  const uid = await ownerOf(home);
  const owners = [0, uid];

  for (const user of users.filter(name => name !== undefined)) {
    const account = await lookupAccount(user, env);

    owners.push(account?.uid ?? 0);
  }

  return owners;
};

/**
 * Refuses a config file that is not root's, or that contradicts the installed
 * unit, as what chooses the data directory.
 *
 * @param {PlainConfig} config - The config
 * @param {string | undefined} installed - The installed unit's data directory
 * @returns {void}
 */
const assertHomeChosen = ({ configFile, fileHome, owner }, installed) => {
  if (fileHome && fileHome !== installed && (installed || owner)) {
    throw invalid(
      `${configFile} names the data directory ${JSON.stringify(fileHome)}, which root did not: pass the one to use with --home`
    );
  }
};

/**
 * The plain fields of the config a command finds by its flags and environment,
 * whoever wrote it: as root, all that leads to its daemon.
 *
 * @param {{ env: NodeJS.ProcessEnv, home?: string, configFile?: string }}
 * options - The environment, and the data directory or config file named
 * @returns {Promise<PlainConfig>} The fields
 */
export const clientConfig = async options => {
  const { configFile } = configLocation(options);
  const owner = await ownerOf(configFile);

  return loadPlainConfig({ ...options, owners: [0, owner] });
};

/**
 * The plain fields of the config an installer reads as root. Only root chooses
 * the data directory: by its flag, its environment, the installed unit or a
 * config file of its own.
 *
 * @param
 * {{ home?: string, configFile?: string, user?: string, env: NodeJS.ProcessEnv }}
 * options - The data directory, config file and account named, if any
 * @returns {Promise<PlainConfig>} The fields
 */
export const rootConfig = async ({ home, configFile, user, env }) => {
  const named = home ?? (env.VESPIARY_HOME && resolve(env.VESPIARY_HOME));
  const unit = await installedUnit('system', env);
  const target = named || unit?.home;
  const { initialHome } = configLocation({ env, home: target });
  const installed = unit?.home === initialHome ? unit.user : undefined;
  const owners = await configOwners(initialHome, [user, installed], env);
  const config = await loadPlainConfig({
    env,
    home: target,
    configFile,
    owners,
  });

  if (!named && (configFile ?? env.VESPIARY_CONFIG)) {
    assertHomeChosen(config, unit?.home);
  }

  return config;
};
