import { stat } from 'node:fs/promises';

import { hasErrorCode } from '#core/errors.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { openStore, pingStore } from '#store/index.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check, Client, DaemonRuntime } from '../types.d.ts' */

/**
 * @typedef {object} DaemonState
 * @property {Check[]} checks - The daemon and store checks
 * @property {any} status - `GET /status`, or null
 * @property {any} settings - Every settings section, or null
 * @property {DaemonRuntime} runtime - Channels, accounts and the executor
 * @property {boolean} up - Whether the daemon answered its health check
 */

/**
 * A daemon route that a module may not mount: null instead of a 404 error.
 *
 * @template T
 * @param {Promise<any>} request - The request
 * @param {(body: any) => T} pick - Takes the wanted part of the answer
 * @returns {Promise<T | null>} The part, or null without the route
 */
const optional = async (request, pick) => {
  try {
    const body = await request;

    return pick(body);
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * The check of the daemon's status, warning when its version differs from
 * the CLI's.
 *
 * @param {Client} client - The daemon
 * @param {any} status - `GET /status`
 * @returns {Check} The check
 */
const daemonCheck = (client, status) => {
  const version = status.node?.version;
  const note = version && version !== VERSION ? ` (CLI is ${VERSION})` : '';
  const role = status.node?.leader ? 'leader' : 'follower';

  return {
    id: 'daemon',
    label: 'daemon',
    status: note ? 'warn' : 'ok',
    detail: `${client.describe()}: v${version}${note}, ${role}, orchestrator ${status.orchestrator?.state}`,
  };
};

/**
 * Asks the daemon whether its store is ready.
 *
 * @param {Client} client - The daemon
 * @param {BootstrapConfig | null} config - The bootstrap config, for the driver
 * name
 * @returns {Promise<Check>} The store check
 */
const readyCheck = async (client, config) => {
  const ready = await client.send('GET', '/readyz');

  await ready.body?.cancel();

  return {
    id: 'store',
    label: 'store',
    status: ready.ok ? 'ok' : 'fail',
    detail: ready.ok
      ? `${config?.store.driver ?? 'store'} answers through the daemon`
      : `daemon reports the store unavailable (${ready.status})`,
  };
};

/**
 * Every settings section's value.
 *
 * @param {Client} client - The daemon
 * @returns {Promise<Record<string, any>>} Section name → value
 */
const readSettings = async client => {
  const body = await client.get('/settings');

  return Object.fromEntries(
    Object.entries(body.sections).map(([name, entry]) => [
      name,
      /** @type {any} */ (entry).value,
    ])
  );
};

/**
 * Store check without a daemon: opens it (sqlite only if the file exists, so
 * doctor never creates one).
 *
 * @param {BootstrapConfig} config - The bootstrap config
 * @returns {Promise<Check>} The store check
 */
const directStoreCheck = async config => {
  const check = { id: 'store', label: 'store' };

  if (config.store.driver === 'sqlite') {
    try {
      await stat(config.store.url);
    } catch {
      return {
        ...check,
        status: 'warn',
        detail: `${config.store.url} does not exist yet (run vespiary init)`,
      };
    }
  }

  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    log: createLogger({ level: 'silent' }),
  });

  try {
    await pingStore(store);

    return {
      ...check,
      status: 'ok',
      detail: `${config.store.driver} reachable`,
    };
  } catch (error) {
    return {
      ...check,
      status: 'fail',
      detail: /** @type {Error} */ (error).message,
    };
  } finally {
    try {
      await store.close();
    } catch {
      // The check result stands whether or not the store closes cleanly.
    }
  }
};

/**
 * Fills `state` from a running daemon: its status, settings and runtime.
 * Throws at the first request that fails, keeping what was read before.
 *
 * @param {Client} client - The daemon
 * @param {BootstrapConfig | null} config - The bootstrap config
 * @param {DaemonState} state - Filled in place
 * @returns {Promise<void>}
 */
const readDaemon = async (client, config, state) => {
  const healthy = await client.healthy();

  state.status = await client.get('/status');
  state.up = healthy;
  state.checks.push(daemonCheck(client, state.status));
  state.settings = await readSettings(client);

  const accounts = await client.get('/accounts');

  state.runtime.accounts = accounts.accounts;
  state.runtime.channels = await optional(
    client.get('/messaging/channels'),
    body => body.channels
  );
  state.runtime.executor = await optional(
    client.get('/executor'),
    body => body
  );

  const store = await readyCheck(client, config);

  state.checks.push(store);
};

/**
 * Checks the daemon and its store, and reads what the later checks need. An
 * unreachable daemon fails (nothing runs jobs or answers chat without it) and
 * the store is then checked directly.
 *
 * @param {() => Promise<Client>} connect - Connects to the daemon
 * @param {BootstrapConfig | null} config - The bootstrap config
 * @returns {Promise<DaemonState>} The checks and what was read
 */
export const daemonChecks = async (connect, config) => {
  /** @type {DaemonState} */
  const state = {
    checks: [],
    status: null,
    settings: null,
    runtime: { channels: null, accounts: [], executor: null },
    up: false,
  };

  try {
    const client = await connect();

    await readDaemon(client, config, state);
  } catch (error) {
    state.checks.push({
      id: 'daemon',
      label: 'daemon',
      status: 'fail',
      detail: /** @type {Error} */ (error).message,
    });

    if (config) {
      const store = await directStoreCheck(config);

      state.checks.push(store);
    }
  }

  return state;
};
