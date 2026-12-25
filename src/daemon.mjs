import { readFile, rm } from 'node:fs/promises';

import { createApiServer } from '#api/server.mjs';
import { createLeaderElector } from '#cluster/leader.mjs';
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { applySeed } from '#config/seed.mjs';
import { clearListenEnv, takeListenFds } from '#core/activation.mjs';
import { createClock, createStoreClock } from '#core/clock.mjs';
import { conflict } from '#core/errors.mjs';
import { createEventBus } from '#core/events.mjs';
import { writeFileAtomic } from '#core/fs.mjs';
import { createLogSink, sinkDestination } from '#core/log-sink.mjs';
import { createLogger } from '#core/logger.mjs';
import { localUrl, socketAnswers } from '#core/net.mjs';
import { ensureNodeId } from '#core/node-id.mjs';
import { NAME_NOT_GIVEN, sameNodeName } from '#core/node-name.mjs';
import { createPaths, ensureHomeDirs } from '#core/paths.mjs';
import { every } from '#core/schedule.mjs';
import { createSecrets, loadMasterKey } from '#core/secrets.mjs';
import { VERSION } from '#core/version.mjs';
import { useJailFor } from '#executor/git-jail/index.mjs';
import { checkBootstrapTerms } from '#integrations/terms.mjs';
import { createServices } from '#services/index.mjs';
import { namespace as usageLeases } from '#services/usage-lease.mjs';
import { createStoreFilesWatch } from '#store/files-watch.mjs';
import { openStore, readStoreTime } from '#store/index.mjs';
import { migrate } from '#store/migrate.mjs';

import {
  CLOCK_WARN_MS,
  DEFAULT_INTERVALS,
  PIDFILE_MODE,
  SHUTDOWN_SIGNALS,
  USAGE_RECEIPT_TTL_MS,
} from './constants.mjs';
import { createDefaultModules, createModuleRegistry } from './modules.mjs';
import { Shutdown } from './shutdown.mjs';
import { checkHome, checkStart } from './start-checks.mjs';

/** @import { Logger } from 'pino' */
/** @import { LeaderElector } from '#cluster/types.d.ts' */
/** @import { BootstrapConfig } from '#config/types.d.ts' */
/** @import { LogSink } from '#core/log-sink.mjs' */
/** @import { StoreClock } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Daemon, DaemonOptions, ModuleContext } from '#src/types.d.ts' */
/** @import { Store } from '#store/types.d.ts' */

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
 * The store's clock for a postgres store, which every member shares; null
 * for sqlite, where the local clock is the only one.
 *
 * @param {Store} store - The opened store
 * @returns {StoreClock | null} The store clock
 */
const storeClockFor = store => {
  if (store.driver !== 'postgres') {
    return null;
  }

  return createStoreClock({
    base: createClock(),
    /**
     * Reads the store's current time.
     *
     * @returns {Promise<number>} The time in ms
     */
    read: () => readStoreTime(store),
  });
};

/**
 * Applies migrations and aligns with the store's clock.
 *
 * @param {Store} store - The opened store
 * @param {StoreClock | null} storeClock - The store clock, if shared
 * @param {Logger} log - The daemon log
 * @returns {Promise<void>}
 */
const prepareStore = async (store, storeClock, log) => {
  const applied = await migrate(store);

  if (applied.length > 0) {
    log.info({ migrations: applied }, 'applied migrations');
  }

  if (!storeClock) {
    return;
  }

  const offsetMs = await storeClock.sync();

  if (Math.abs(offsetMs) > CLOCK_WARN_MS) {
    log.warn({ offsetMs }, "this node's clock is off from the store's");
  }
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
  const seeded = await applySeed({ services, seed: config.seed, env });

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
 * Starts the core periodic tasks: lease reclaim, approval expiry, the node
 * heartbeat, housekeeping, the check of the store's files, clock sync and the
 * remote event tail.
 *
 * @param {ModuleContext} ctx - The module context
 * @param
 * {{ store: Store, storeClock: StoreClock | null, intervals: typeof DEFAULT_INTERVALS, shutdown: Shutdown, checkFiles: () => Promise<void> }}
 * core - The store, its clock, the intervals, the teardown and the check of
 * the store's files
 * @returns {void}
 */
const startTimers = (ctx, core) => {
  const { store, storeClock, intervals, shutdown } = core;
  const { services, log } = ctx;

  /**
   * Runs a task periodically, logging failures.
   *
   * @param {string} name - The task name, for the log
   * @param {number} ms - The interval
   * @param {() => Promise<unknown>} task - The task
   * @returns {void}
   */
  const periodic = (name, ms, task) => {
    shutdown.track(
      every(ms, task, error =>
        log.warn({ err: error, task: name }, 'periodic task failed')
      )
    );
  };

  periodic('reclaim-expired', intervals.reclaimMs, async () => {
    const result = await services.queue.reclaimExpired();

    if (result.requeued.length || result.parked.length) {
      log.warn(result, 'reclaimed jobs with expired leases');
    }
  });
  periodic('expire-approvals', intervals.expireApprovalsMs, () =>
    services.approvals.expireDue()
  );
  periodic('node-heartbeat', intervals.nodeHeartbeatMs, () =>
    services.nodes.heartbeat(ctx.nodeId)
  );
  periodic('housekeeping', intervals.housekeepingMs, async () => {
    await services.webSessions.pruneExpired();
    await services.tokens.revokeOrphans();
    await services.tokens.prune();
    await services.kv.prune(
      usageLeases,
      ctx.clock.now() - USAGE_RECEIPT_TTL_MS
    );
  });
  periodic('request-maintenance', 60_000, async () => {
    await services.requests.closeObsolete();
    await services.requests.checkStale();
  });
  periodic('store-files', intervals.storeFilesMs, core.checkFiles);

  if (storeClock) {
    periodic('clock-sync', intervals.clockSyncMs, () => storeClock.sync());
  }

  if (store.driver === 'postgres') {
    const stopTail = services.eventsLog.startRemoteTail({
      intervalMs: intervals.eventTailMs,
    });

    shutdown.defer(stopTail);
  }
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
 * Shuts down on SIGTERM or SIGINT; a second signal exits at once.
 *
 * @param {Logger} log - The daemon log
 * @param {Shutdown} shutdown - The teardown
 * @param {DaemonOptions['exit']} exit - Ends the process on a second signal
 * @returns {void}
 */
const handleSignals = (log, shutdown, exit) => {
  let signals = 0;

  /**
   * Starts the shutdown, or exits when one already runs.
   *
   * @param {NodeJS.Signals} signal - The signal received
   * @returns {void}
   */
  const onSignal = signal => {
    signals += 1;

    if (signals > 1) {
      log.warn({ signal }, 'second signal, exiting now');
      exit?.(1);

      return;
    }

    void shutdown.run(signal);
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, onSignal);
  }

  shutdown.deferLast(() => {
    for (const signal of SHUTDOWN_SIGNALS) {
      process.off(signal, onSignal);
    }
  });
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
const loadNode = async options => {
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

/** @param {import('#services/types.d.ts').Services} services - Request queue */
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

/**
 * Boots one node: config, master key, store + migrations, services, seed,
 * node registration, API (TCP + unix socket), leader election, modules and
 * the core timers. Resolves once listening.
 *
 * @param {DaemonOptions} [options] - Where the config comes from, the log,
 * the modules and test overrides
 * @returns {Promise<Daemon>} The running daemon
 */
export const startDaemon = async (options = {}) => {
  // Taken first, before anything starts a process: the variables must not
  // reach one, and the descriptors are close-on-exec already (Node marks
  // every inherited one so).
  const listenFds = takeListenFds(options.env ?? process.env);

  clearListenEnv(process.env);

  const node = await loadNode(options);
  const { config, log } = node;
  // Before anything can start a program, also on a node that runs no jobs now:
  // the folders of earlier ones are still there.
  if (config.executor.agentUser) {
    await useJailFor(node.paths, config.executor.agentUser);
  }
  const store = openStore({
    driver: config.store.driver,
    url: config.store.url,
    log,
  });
  const shutdown = new Shutdown(log);

  shutdown.defer(() => store.close());

  try {
    const daemon = await bootNode(node, {
      options,
      store,
      shutdown,
      listenFds,
    });

    return daemon;
  } catch (error) {
    await shutdown.run('startup failed');

    throw error;
  }
};
