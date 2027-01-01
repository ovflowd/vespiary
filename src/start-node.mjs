import { rm } from 'node:fs/promises';

import { assertSeparateFolder } from '#api/project-folders.mjs';
import { createApiServer } from '#api/server.mjs';
import { createLeaderElector } from '#cluster/leader.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { applySeed } from '#config/seed.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';
import { createClock } from '#core/clock.mjs';
import { createEventBus } from '#core/events.mjs';
import { createLogSink, sinkDestination } from '#core/log-sink.mjs';
import { createLogger } from '#core/logger.mjs';
import { localUrl } from '#core/net.mjs';
import { ensureNodeId } from '#core/node-id.mjs';
import { NAME_NOT_GIVEN, sameNodeName } from '#core/node-name.mjs';
import { createPaths, ensureHomeDirs } from '#core/paths.mjs';
import { withTimeout } from '#core/schedule.mjs';
import { createSecrets, loadMasterKey } from '#core/secrets.mjs';
import { VERSION } from '#core/version.mjs';
import { checkBootstrapTerms } from '#integrations/terms.mjs';
import { createServices } from '#services/index.mjs';
import { createStoreFilesWatch } from '#store/files-watch.mjs';

import {
  DEFAULT_INTERVALS,
  FAILED_STOP_MS,
  PIDFILE_MODE,
  RESTART_EXIT_CODE,
} from './constants.mjs';
import { handleSignals } from './daemon-signals.mjs';
import { startTimers } from './daemon-timers.mjs';
import { createDefaultModules, createModuleRegistry } from './modules.mjs';
import {
  assertNotRunning,
  checkBeforeListening,
  checkStart,
} from './start-checks.mjs';
import { prepareStore, storeClockFor } from './start-store.mjs';

/** @import { Logger } from 'pino' */
/** @import { LeaderElector } from '#cluster/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { LogSink } from '#core/log-sink.mjs' */
/** @import { RestoreOutcome } from '#services/backup-types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Daemon, DaemonOptions, ModuleContext } from '#src/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { Shutdown } from './shutdown.mjs' */

/**
 * Applies the seed and registers this node.
 *
 * @param {Services} services - The service layer
 * @param
 * {{ config: BootstrapConfig, env: NodeJS.ProcessEnv, nodeId: string, log: Logger }}
 * boot - The configuration, environment, node id and log
 * @returns {Promise<void>}
 */
const seedAndRegister = async (services, { config, env, nodeId, log }) => {
  // Before anything is kept in memory, or a change that another server makes
  // during this start would be missed.
  await services.eventsLog.followFromHere();
  await services.terms.defer();
  const missing = await checkBootstrapTerms(services, config.seed);

  if (missing.length > 0) {
    log.warn(
      { accounts: missing },
      'left out seeded accounts that do not exist: take a renamed or removed one out of the seed, add a new one with vespiary init --config <file>'
    );
  }

  // Nobody is here to accept the terms of an account.
  const seed = { ...config.seed, accounts: [] };
  // Two servers can start for the first time with one seed: the second one
  // waits here, then finds everything there.
  const seeded = await services.people.alone(() =>
    applySeed({
      services,
      seed,
      env,
      /**
       * Refuses a seeded project in Vespiary's own folders.
       * @param {string} source - Its folder
       * @returns {Promise<string>} The folder without links
       */
      checkFolder: source => assertSeparateFolder(config, source),
    })
  );

  if (Object.values(seeded).some(items => items.length > 0)) {
    log.info({ seeded }, 'applied seed');
  }

  const node = await services.nodes.register({
    id: nodeId,
    name: config.cluster.nodeName,
    nameFromHost: config.cluster.nameFromHost,
    role: config.cluster.mode,
    labels: config.cluster.labels,
    capacity: config.cluster.capacity,
    version: VERSION,
    platform: process.platform,
    capabilities: config.cluster.capabilities,
  });

  if (
    !config.cluster.nameFromHost &&
    !sameNodeName(node.name, config.cluster.nodeName)
  ) {
    log.warn(
      { asked: config.cluster.nodeName, name: node.name },
      NAME_NOT_GIVEN
    );
  }

  config.cluster.nodeName = node.name;
};

/**
 * Runs the election, then the modules, and starts or stops the leader-only
 * modules as leadership changes.
 *
 * @param {LeaderElector} elector - The leader elector
 * @param {ReturnType<typeof createModuleRegistry>} registry - The modules
 * @param {{ log: Logger, shutdown: Shutdown }} daemon - The log and teardown
 * @returns {Promise<void>}
 */
const startLeadership = async (elector, registry, { log, shutdown }) => {
  /**
   * Starts or stops the leader-only modules.
   *
   * @param {boolean} leader - Whether this node now leads
   * @returns {void}
   */
  const onLeaderChange = leader => {
    log.info({ leader }, 'leadership changed');
    void registry.setLeader(leader);
  };

  elector.on('change', onLeaderChange);
  shutdown.defer(async () => {
    elector.off('change', onLeaderChange);
    await registry.stop();
    await elector.stop();
  });

  await elector.start();
  await registry.start();
};

/**
 * @param {string} file - Where the daemon's process id goes
 * @param {Shutdown} shutdown - Which removes it again
 * @returns {Promise<void>}
 */
const writePidfile = async (file, shutdown) => {
  await writeFileAtomic(file, `${process.pid}\n`, { mode: PIDFILE_MODE });
  shutdown.defer(() => rm(file, { force: true }));
};

/**
 * @param {Shutdown} shutdown - The teardown
 * @param {DaemonOptions['exit']} exit - Ends the process
 * @returns {() => Promise<void>} Stops the daemon for the service manager or
 * the container to start it again
 */
const restarter = (shutdown, exit) => async () => {
  await withTimeout(shutdown.run('a restore waits'), FAILED_STOP_MS);
  exit?.(RESTART_EXIT_CODE);
};

/**
 * Keeps how a restore from the dashboard ended, for owners to see.
 *
 * @param {Services} services - The service layer
 * @param {RestoreOutcome | null} outcome - How it ended
 * @param {Logger} log - The daemon log
 * @returns {Promise<void>}
 */
const reportRestore = async (services, outcome, log) => {
  if (!outcome) {
    return;
  }

  const { ok, id, sha256, error, by } = outcome;
  await services.backup.noteRestore(outcome);

  if (ok) {
    log.warn({ backup: id, sha256 }, 'restored the database from a backup');

    return;
  }

  log.error({ backup: id, sha256, error }, 'the restore failed');
  await services.audit.record({
    actor: by?.actor ?? 'cli',
    actorPersonId: by?.personId ?? undefined,
    via: 'web',
    action: 'store.restore.failed',
    target: id,
    data: { sha256, error },
  });
};

/**
 * Loads what a node needs before its store: config, log, home directories,
 * master key and node id.
 *
 * @param {DaemonOptions} options - The daemon options
 * @returns
 * {Promise<Omit<ModuleContext, 'services' | 'clock' | 'isLeader' | 'leaderEpoch' | 'verifyLeader' | 'url'> & { env: NodeJS.ProcessEnv, sink: LogSink | null, keyCreated: boolean }>}
 * The node's base context, the sink of its errors when it made its log, and
 * whether this start created the master key
 */
export const loadNode = async options => {
  const env = options.env ?? process.env;
  let config = options.config;

  if (!config) {
    config = await loadBootstrapConfig({
      env,
      configFile: options.configFile,
      home: options.home,
    });
  }

  const sink = options.log ? null : createLogSink();
  const log =
    options.log ??
    createLogger({
      level: config.logLevel,
      destination: sink ? sinkDestination(config.logLevel, sink) : undefined,
    });
  const paths = createPaths(config.home);

  if (process.getuid?.() === 0) {
    log.warn(
      'the daemon runs as root, and so does all that its orchestrator and jobs do: give it an account of its own (docs/deployment/bare-metal.md#a-daemon-that-runs-as-root)'
    );
  }

  await ensureHomeDirs(paths);
  await assertNotRunning(config, paths.pidfile);

  const masterKey = await loadMasterKey(config.masterKey, env);

  if (masterKey.created) {
    log.warn(
      { file: 'file' in config.masterKey ? config.masterKey.file : null },
      'created a new master key, back it up'
    );
  }

  const nodeId = await ensureNodeId(paths.nodeId);
  const events = createEventBus({
    /**
     * Logs a listener that threw.
     *
     * @param {unknown} error - What it threw
     * @param {{ type: string }} event - The event it was handling
     * @returns {void}
     */
    onError: (error, event) =>
      log.error({ err: error, type: event.type }, 'event listener failed'),
  });

  return {
    env,
    config,
    log,
    paths,
    nodeId,
    events,
    secrets: createSecrets(masterKey.key),
    keyCreated: masterKey.created,
    sink,
  };
};

/**
 * The context every module gets. Leadership is read from the elector, the
 * API URL from `api` once the server listens.
 *
 * @param {Awaited<ReturnType<typeof loadNode>>} node - The node's base context
 * @param
 * {{ services: Services, clock: ModuleContext['clock'], elector: LeaderElector, api: { url: string | null }, restart: () => Promise<void> }}
 * parts - The services, the clock, the elector, the API URL holder and how to
 * start again
 * @returns {ModuleContext} The context
 */
const createContext = (node, { services, clock, elector, api, restart }) => ({
  restart,
  config: node.config,
  env: node.env,
  services,
  events: node.events,
  log: node.log,
  paths: node.paths,
  nodeId: node.nodeId,
  secrets: node.secrets,
  clock,

  /**
   * Whether this node leads.
   *
   * @returns {boolean} True while it holds the leader lease
   */
  isLeader: () => elector.isLeader(),

  /**
   * The fencing epoch of this node's leadership.
   *
   * @returns {number} The epoch, 0 when not leading
   */
  leaderEpoch: () => elector.epoch(),

  /**
   * Re-reads the leader lease.
   *
   * @returns {Promise<boolean>} False (after stepping down) when this node no
   * longer leads
   */
  verifyLeader: () => elector.verify(),

  /**
   * The API's TCP URL as local processes reach it.
   *
   * @returns {string | null} The URL, null until the server listens
   */
  url: () => api.url,
});

/**
 * Starts writing the daemon's errors to the log, once the store is there.
 *
 * @param {LogSink | null} sink - The sink, null when the log came from the
 * caller
 * @param {Services} services - The services
 * @param {Shutdown} shutdown - The teardown
 * @returns {void}
 */
const attachLogSink = (sink, services, shutdown) => {
  if (sink) {
    shutdown.defer(
      sink.attach(entry => services.logs.record('daemon.log', { data: entry }))
    );
  }
};

/**
 * What must be done before the API listens, so that no leftover token is
 * answered even once, and no list from states of tasks that are behind: after a
 * stop during which jobs ended, or the upgrade that added them.
 *
 * @param {Services} services - The service layer
 * @param {Logger} log - The daemon log
 * @returns {Promise<void>}
 */
const catchUp = async ({ tokens, tasks }, log) => {
  await tokens.revokeOrphans();

  try {
    await tasks.settle();
  } catch (error) {
    // The timer tries again, and a node must start without it.
    log.warn({ err: error }, 'could not bring the tasks up to date');
  }
};

/** @param {Services} services - Request queue */
const prepareRequests = async ({ requests }) => {
  await requests.closeObsolete();
  await requests.answerBacklog();
  await requests.restoreOwed();
  await requests.checkStale();
};

/**
 * Builds the API and registers its teardown.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {NonNullable<DaemonOptions['modules']>} modules - Whose routes it has
 * @param {Shutdown} shutdown - The teardown
 * @returns {ReturnType<typeof createApiServer>} The server, not yet listening
 */
const createServer = async (ctx, modules, shutdown) => {
  const server = await createApiServer({ ctx, modules });

  // Runs after the server closed, so its last requests are saved too.
  shutdown.defer(() => ctx.services.tokenGuard.flush());
  shutdown.defer(() => server.close());

  return server;
};

/**
 * Boots the store-backed part of a node: migrations, services, seed, node
 * registration, API (TCP + unix socket), pidfile, timers, leader election
 * and modules.
 *
 * @param {Awaited<ReturnType<typeof loadNode>>} node - The node's base context
 * @param
 * {{ options: DaemonOptions, store: Store, shutdown: Shutdown, listenFds: number[], restored: RestoreOutcome | null }}
 * boot - The daemon options, the opened store, the teardown, the sockets
 * systemd passed, and how a restore before this start ended
 * @returns {Promise<Daemon>} The running daemon
 */
const bootNode = async (node, boot) => {
  const { options, store, shutdown, listenFds, restored } = boot;
  const { env, config, log, paths, nodeId } = node;
  const storeClock = storeClockFor(store);
  const clock = storeClock ?? createClock();

  await prepareStore(store, storeClock, log, node);

  const services = createServices({
    store,
    events: node.events,
    log,
    clock,
    secrets: node.secrets,
    paths,
    nodeId,
    queue: options.queue,
  });

  await seedAndRegister(services, { config, env, nodeId, log });
  await reportRestore(services, restored, log);
  await catchUp(services, log);
  attachLogSink(node.sink, services, shutdown);

  const elector = createLeaderElector({ config, services, log, nodeId, clock });

  const api = { url: /** @type {string | null} */ (null) };
  const restart = restarter(shutdown, options.exit);
  const ctx = createContext(node, { services, clock, elector, api, restart });
  await checkBeforeListening(ctx, node.keyCreated);
  const modules = options.modules ?? createDefaultModules();
  const registry = createModuleRegistry({ modules, ctx });
  const server = await createServer(ctx, modules, shutdown);

  if (listenFds.length > 1) {
    log.warn(
      `systemd passed ${listenFds.length} sockets: the daemon listens on the first`
    );
  }

  const address = await server.listen({ fd: listenFds[0] });

  api.url = localUrl(address.host, address.port);
  log.info(
    { url: address.url, socket: address.socket, nodeId, version: VERSION },
    'listening'
  );

  await writePidfile(paths.pidfile, shutdown);

  const intervals = { ...DEFAULT_INTERVALS, ...options.intervals };
  const checkFiles = createStoreFilesWatch(store, log);

  await checkStart(ctx);
  await prepareRequests(services);
  startTimers(ctx, { store, storeClock, intervals, shutdown, checkFiles });
  await startLeadership(elector, registry, { log, shutdown });
  await checkFiles();

  if (options.handleSignals ?? true) {
    handleSignals(log, shutdown, options.exit);
  }

  return {
    ctx,
    config,
    server,
    url: address.url,
    socket: address.socket,
    /**
     * Stops the daemon, once.
     *
     * @param {string} [reason] - Why, for the log
     * @returns {Promise<void>}
     */
    stop: reason => shutdown.run(reason),
  };
};

export { bootNode };
