import { stat } from 'node:fs/promises';

import { hasErrorCode } from '#core/errors.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { storeReason } from '#store/errors.mjs';
import { storeFilesProblem } from '#store/files-watch.mjs';
import { openStore, pingStore } from '#store/index.mjs';
import { storeExposure } from '#store/postgres-exposure.mjs';

import { databaseCheck } from './database.mjs';

/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { Check, Client, DaemonRuntime } from '../types.d.ts' */
/** @import { DaemonEnvironment } from './types.d.ts' */

/**
 * @typedef {object} DaemonState
 * @property {Check[]} checks - The daemon and store checks
 * @property {any} status - `GET /status`, or null
 * @property {any} settings - Every settings section, or null
 * @property {DaemonRuntime} runtime - Channels, accounts, the executor and
 * the daemon's provider detection
 * @property {DaemonEnvironment | null} environment - What the daemon runs
 * with, or null from one too old to say or over TCP
 * @property {boolean} local - Whether the daemon was reached over its unix
 * socket, so it runs on this machine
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
 * Whether the daemon holds SQLite's locks on its database files and none of
 * them was deleted under it, as its status reports. No check where it cannot
 * tell: PostgreSQL, a platform without `/proc`, or an older daemon.
 *
 * @param {any} status - `GET /status`
 * @returns {Check | null} The check, or null
 */
export const storeFilesCheck = status => {
  const files = status?.store?.files;

  if (!files) {
    return null;
  }

  const problem = storeFilesProblem(files);

  return {
    id: 'store-files',
    label: 'store files',
    status: problem?.level ?? 'ok',
    detail:
      problem?.text ?? "the daemon holds SQLite's locks on its database files",
  };
};

/**
 * A note for a daemon whose searches read all text, because its PostgreSQL
 * lacks an extension or may not use it. No check for the others, or from an older daemon.
 *
 * @param {any} status - `GET /status`
 * @returns {Check | null} The check, or null
 */
export const searchIndexCheck = status =>
  status?.store?.searchIndex === false
    ? {
        id: 'store-search',
        label: 'search',
        status: 'warn',
        detail:
          'searching jobs and logs is slow with many of them, as PostgreSQL lacks the extension pg_trgm or the role of Vespiary may not use it. As an administrator, run CREATE EXTENSION IF NOT EXISTS pg_trgm in the database of Vespiary, and GRANT USAGE on the schema of the extension to that role. Then stop every node that shares the database, and start them again',
      }
    : null;

/**
 * The checks of the database, as the daemon sees it.
 *
 * @param {Client} client - The daemon
 * @param {BootstrapConfig | null} config - The bootstrap config
 * @param {any} status - `GET /status`
 * @returns {Promise<Check[]>} The checks
 */
const storeChecks = async (client, config, status) => {
  const ready = await readyCheck(client, config);
  // A satellite's own database holds little that is worth a backup.
  const database =
    config?.cluster.mode === 'satellite' ? null : databaseCheck(status);
  const others = [database, storeFilesCheck(status), searchIndexCheck(status)];

  return [ready, ...others.filter(check => check !== null)];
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
 * Store check without a daemon. Nothing but the daemon may open a SQLite
 * store, and a daemon that does not answer may still be running (its event
 * loop busy with a large backup, say), so doctor only says whether the file
 * exists. PostgreSQL is checked over its own connection.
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

    return {
      ...check,
      status: 'skip',
      detail: `${config.store.url} is checked only through the daemon, the one program that may open it`,
    };
  }

  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    synchronous: config.store.synchronous,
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
      detail: storeReason(error),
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
 * Check for configuration beyond physical capacity and expired history.
 * @param {Client} client - Daemon client
 * @returns {Promise<Check[]>} Capacity warnings
 */
const capacityChecks = async client => {
  const body = await optional(client.get('/capacity'), value => value);
  const warnings = [];
  if (body?.pool?.requested > body?.pool?.hostTotal) {
    warnings.push('Pool max exceeds available host RAM.');
  }
  if (
    body?.pool &&
    (body.pool.enforcedMax === null ||
      Math.abs(body.pool.enforcedMax - body.pool.requested) >= 65536)
  ) {
    warnings.push(
      body.pool.enforcementHint ??
        'The configured pool maximum could not be verified in the job slice.'
    );
  }
  if (body?.history?.stale) {
    warnings.push(`${body.history.stale} learned memory profiles are stale.`);
  }
  return warnings.length
    ? [
        {
          id: 'memory-capacity',
          label: 'Memory capacity',
          status: 'warn',
          detail: warnings.join(' '),
        },
      ]
    : [];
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
  const capacity = await capacityChecks(client);
  state.checks.push(...capacity);

  const accounts = await client.get('/accounts');

  state.runtime.accounts = accounts.accounts;
  state.runtime.channels = await optional(
    client.get('/messaging/channels'),
    body => body.channels
  );
  state.runtime.executor = await optional(
    client.get('/executor', { probe: true }),
    body => body
  );
  // The daemon tells only its unix socket what it runs with; over --url
  // doctor checks this machine with this shell's.
  if (state.local) {
    state.environment = await optional(
      client.get('/environment'),
      body => body
    );
  }

  state.runtime.providers = await optional(
    client.get('/providers', { refresh: true }),
    body => body
  );

  const store = await storeChecks(client, config, state.status);
  const stale = state.status?.requests?.stale;
  if (stale) {
    state.checks.push({
      id: 'stale-requests',
      label: 'stale requests',
      status: 'warn',
      detail: `${stale} request(s) missed the 10-minute orchestrator deadline. Check the Requests queue for human follow-up.`,
    });
  }

  state.checks.push(...store);
  const count = await optional(
    client.post('/memories', { action: 'list', limit: 1 }),
    body => body.reviewCount
  );
  if (count) {
    state.checks.push({
      id: 'memory-review',
      label: 'Memory',
      status: 'warn',
      detail: `${count} excluded from automatic context. Review flagged notes in the Memory tab.`,
    });
  }

  const tokens = await optional(client.get('/tokens'), body => body.tokens);

  state.checks.push(...oldTokensCheck(tokens ?? []));
};

/**
 * Warns about tokens with a role instead of a person that no longer work, until
 * they are revoked.
 *
 * @param {any[]} tokens - `GET /tokens`
 * @returns {Check[]} The warning, if there are any
 */
const oldTokensCheck = tokens => {
  const labels = tokens
    .filter(({ retired }) => retired)
    .map(({ label }) => label);

  return labels.length > 0
    ? [
        {
          id: 'old-tokens',
          label: 'API tokens',
          status: 'warn',
          detail: `${labels.length} with a role and no person no longer work: ${labels.join(', ')}. Convert them under System → API tokens (vespiary tokens convert <id>), or make a new one for each program (vespiary tokens create --for <name> --allow <permissions>) and revoke the old. Let MCP clients that run the queue sign in instead: a new token only reads there.`,
        },
      ]
    : [];
};

/**
 * Checks the daemon and its store, and reads what the later checks need. An
 * unreachable daemon fails (nothing runs jobs or answers chat without it) and
 * the store is then checked without it, as far as that is safe.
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
    runtime: { channels: null, accounts: [], executor: null, providers: null },
    environment: null,
    local: false,
    up: false,
  };

  try {
    const client = await connect();

    state.local = client.target.kind === 'socket';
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

  const exposure = config && storeExposure(config.store);

  if (exposure) {
    state.checks.push({
      id: 'store-connection',
      label: 'store connection',
      status: 'warn',
      detail: `${exposure}. A later version will not start without either.`,
    });
  }

  return state;
};
