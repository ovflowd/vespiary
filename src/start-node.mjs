import { readFile, rm } from 'node:fs/promises';

import { assertSeparateFolder } from '#api/project-folders.mjs';
import { createApiServer } from '#api/server.mjs';
import { createLeaderElector } from '#cluster/leader.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { applySeed } from '#config/seed.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';
import { createClock } from '#core/clock.mjs';
import { conflict } from '#core/errors.mjs';
import { createEventBus } from '#core/events.mjs';
import { createLogSink, sinkDestination } from '#core/log-sink.mjs';
import { createLogger } from '#core/logger.mjs';
import { localUrl, socketAnswers } from '#core/net.mjs';
import { ensureNodeId } from '#core/node-id.mjs';
import { NAME_NOT_GIVEN, sameNodeName } from '#core/node-name.mjs';
import { createPaths, ensureHomeDirs } from '#core/paths.mjs';
import { createSecrets, loadMasterKey } from '#core/secrets.mjs';
import { VERSION } from '#core/version.mjs';
import { checkBootstrapTerms } from '#integrations/terms.mjs';
import { createServices } from '#services/index.mjs';
import { createStoreFilesWatch } from '#store/files-watch.mjs';

import { DEFAULT_INTERVALS, PIDFILE_MODE } from './constants.mjs';
import { handleSignals } from './daemon-signals.mjs';
import { startTimers } from './daemon-timers.mjs';
import { createDefaultModules, createModuleRegistry } from './modules.mjs';
import { checkHome, checkStart } from './start-checks.mjs';
import { prepareStore, storeClockFor } from './start-store.mjs';

/** @import { Logger } from 'pino' */
/** @import { LeaderElector } from '#cluster/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { LogSink } from '#core/log-sink.mjs' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Daemon, DaemonOptions, ModuleContext } from '#src/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */
/** @import { Shutdown } from './shutdown.mjs' */

/**
 * The pid in a pidfile.
 *
 * @param {string} pidfile - The pidfile path
 * @returns {Promise<string>} Its trimmed content, empty when unreadable
 */
const readPid = async pidfile => {
  try {
    const content = await readFile(pidfile, 'utf8');

    return content.trim();
  } catch {
    return '';
  }
};

/**
 * Refuses a second daemon on the same home before it touches the store: the
 * first one answers on the socket.
 *
 * @param {BootstrapConfig} config - The bootstrap configuration
 * @param {string} pidfile - The pidfile path
 * @returns {Promise<void>}
 */
const assertNotRunning = async (config, pidfile) => {
  const running = await socketAnswers(config.socket);

  if (!running) {
    return;
  }

  const pid = await readPid(pidfile);
  const which = pid ? ` (pid ${pid})` : '';

  throw conflict(
    `a Vespiary daemon is already running for ${config.home}${which}`
  );
};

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
  await services.terms.defer();
  await checkBootstrapTerms(services, config.seed);
  const seeded = await applySeed({
    services,
    seed: config.seed,
    env,
    /**
     * Refuses a seeded project in Vespiary's own folders.
     * @param {string} source - Its folder
     * @returns {Promise<string>} The folder without links
     */
    checkFolder: source => assertSeparateFolder(config, source),
  });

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
 * Loads what a node needs before its store: config, log, home directories,
 * master key and node id.
 *
 * @param {DaemonOptions} options - The daemon options
 * @returns
 * {Promise<Omit<ModuleContext, 'services' | 'clock' | 'isLeader' | 'leaderEpoch' | 'verifyLeader' | 'url'> & { env: NodeJS.ProcessEnv, sink: LogSink | null }>}
 * The node's base context, and the sink of its errors when it made its log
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
      'created a new master key: back it up'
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
    sink,
  };
};

/**
 * The context every module gets. Leadership is read from the elector, the
 * API URL from `api` once the server listens.
 *
 * @param {Awaited<ReturnType<typeof loadNode>>} node - The node's base context
 * @param
 * {{ services: Services, clock: ModuleContext['clock'], elector: LeaderElector, api: { url: string | null } }}
 * parts - The services, the clock, the elector and the API URL holder
 * @returns {ModuleContext} The context
 */
const createContext = (node, { services, clock, elector, api }) => ({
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

/** @param {Services} services - Request queue */
const prepareRequests = async ({ requests }) => {
  await requests.closeObsolete();
  await requests.answerBacklog();
  await requests.restoreOwed();
  await requests.checkStale();
};

/**
 * Boots the store-backed part of a node: migrations, services, seed, node
 * registration, API (TCP + unix socket), pidfile, timers, leader election
 * and modules.
 *
 * @param {Awaited<ReturnType<typeof loadNode>>} node - The node's base context
 * @param
 * {{ options: DaemonOptions, store: Store, shutdown: Shutdown, listenFds: number[] }}
 * boot - The daemon options, the opened store, the teardown and the sockets
 * systemd passed
 * @returns {Promise<Daemon>} The running daemon
 */
const bootNode = async (node, { options, store, shutdown, listenFds }) => {
  const { env, config, log, paths, nodeId } = node;
  const storeClock = storeClockFor(store);
  const clock = storeClock ?? createClock();

  await prepareStore(store, storeClock, log);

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
  // Before the API listens, so no leftover token is answered even once.
  await services.tokens.revokeOrphans();
  attachLogSink(node.sink, services, shutdown);

  const elector = createLeaderElector({ config, services, log, nodeId, clock });

  const api = { url: /** @type {string | null} */ (null) };
  const ctx = createContext(node, { services, clock, elector, api });
  await checkHome(ctx);
  const modules = options.modules ?? createDefaultModules();
  const registry = createModuleRegistry({ modules, ctx });
  const server = await createApiServer({ ctx, modules });

  shutdown.defer(() => server.close());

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

  await writeFileAtomic(paths.pidfile, `${process.pid}\n`, {
    mode: PIDFILE_MODE,
  });
  shutdown.defer(() => rm(paths.pidfile, { force: true }));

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
