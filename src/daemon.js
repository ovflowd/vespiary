import { readFile, rm } from "node:fs/promises";

import { createApiServer } from "./api/server.js";
import { createLeaderElector } from "./cluster/leader.js";
import { loadBootstrapConfig } from "./config/bootstrap.js";
import { applySeed } from "./config/seed.js";
import { createClock, createStoreClock } from "./core/clock.js";
import { VespiaryError } from "./core/errors.js";
import { createEventBus } from "./core/events.js";
import { writeFileAtomic } from "./core/fs.js";
import { createLogger } from "./core/logger.js";
import { localUrl, socketAnswers } from "./core/net.js";
import { ensureNodeId } from "./core/node-id.js";
import { createPaths, ensureHomeDirs } from "./core/paths.js";
import { every } from "./core/schedule.js";
import { createSecrets, loadMasterKey } from "./core/secrets.js";
import { VERSION } from "./core/version.js";
import { createDefaultModules, createModuleRegistry } from "./modules.js";
import { createServices } from "./services/index.js";
import { migrate, openStore } from "./store/index.js";

/** @import { ModuleContext, Module } from './modules.js' */
/** @import { BootstrapConfig } from './config/bootstrap.js' */

/**
 * @typedef {object} DaemonOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [configFile]
 * @property {string} [home]
 * @property {BootstrapConfig} [config]            skip loading (tests, `vespiary init`)
 * @property {import('pino').Logger} [log]
 * @property {Module[]} [modules]                  default: every module
 * @property {boolean} [handleSignals]             install SIGTERM/SIGINT handlers (default true)
 * @property {Partial<typeof DEFAULT_INTERVALS>} [intervals]
 * @property {import('./services/queue.js').QueueOptions} [queue]
 */

/**
 * @typedef {object} Daemon
 * @property {ModuleContext} ctx
 * @property {BootstrapConfig} config
 * @property {import('./api/server.js').ApiServer} server
 * @property {string} url
 * @property {string} socket
 * @property {(reason?: string) => Promise<void>} stop
 */

export const DEFAULT_INTERVALS = {
  reclaimMs: 15_000,
  expireApprovalsMs: 5_000,
  nodeHeartbeatMs: 15_000,
  housekeepingMs: 3_600_000,
  eventTailMs: 1_000,
  clockSyncMs: 15_000,
};

/** Offset from the store's clock worth a warning: NTP keeps members far closer. */
const CLOCK_WARN_MS = 2_000;

const STORE_TIME_SQL = "SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS now";

/**
 * Refuses a second daemon on the same home before it touches the store: the first one answers on the socket.
 * @param {BootstrapConfig} config
 * @param {string} pidfile
 */
async function assertNotRunning(config, pidfile) {
  const running = await socketAnswers(config.socket);
  if (!running) return;
  const pid = await readFile(pidfile, "utf8").catch(() => "");
  const which = pid.trim() ? ` (pid ${pid.trim()})` : "";
  throw new VespiaryError("E_CONFLICT", `a Vespiary daemon is already running for ${config.home}${which}`);
}

/**
 * Boots one node: config, master key, store + migrations, services, seed, node registration, API (TCP + unix
 * socket), leader election, modules and the core timers. Resolves once listening.
 * @param {DaemonOptions} [options]
 * @returns {Promise<Daemon>}
 */
export async function startDaemon(options = {}) {
  const env = options.env ?? process.env;
  let config = options.config;
  if (!config) config = await loadBootstrapConfig({ env, configFile: options.configFile, home: options.home });
  const log = options.log ?? createLogger({ level: config.logLevel });
  const paths = createPaths(config.home);
  await ensureHomeDirs(paths);
  await assertNotRunning(config, paths.pidfile);

  const masterKey = await loadMasterKey(config.masterKey, env);
  if (masterKey.created) {
    log.warn(
      { file: "file" in config.masterKey ? config.masterKey.file : null },
      "created a new master key: back it up",
    );
  }
  const secrets = createSecrets(masterKey.key);
  const nodeId = await ensureNodeId(paths.nodeId);
  const events = createEventBus({
    onError: (error, event) => log.error({ err: error, type: event.type }, "event listener failed"),
  });

  const store = openStore({ driver: config.store.driver, url: config.store.url, log });
  const storeClock =
    store.driver === "postgres"
      ? createStoreClock({
          base: createClock(),
          read: async () => {
            const row = await store.get(STORE_TIME_SQL);
            return Number(row?.now);
          },
        })
      : null;
  const clock = storeClock ?? createClock();
  /** @type {(() => Promise<void>)[]} */
  const cleanups = [() => store.close()];
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  let stopped = false;

  /** @param {string} [reason] */
  const stop = async (reason = "stop") => {
    if (stopped) return;
    stopped = true;
    log.info({ reason }, "shutting down");
    for (const timer of timers) clearInterval(timer);
    for (const cleanup of cleanups.splice(0).toReversed()) {
      try {
        await cleanup();
      } catch (error) {
        log.error({ err: error }, "shutdown step failed");
      }
    }
    log.info("stopped");
  };

  try {
    const applied = await migrate(store);
    if (applied.length > 0) log.info({ migrations: applied }, "applied migrations");
    if (storeClock) {
      const offsetMs = await storeClock.sync();
      if (Math.abs(offsetMs) > CLOCK_WARN_MS) log.warn({ offsetMs }, "this node's clock is off from the store's");
    }

    const services = createServices({ store, events, log, clock, secrets, paths, nodeId, queue: options.queue });
    const seeded = await applySeed({ services, seed: config.seed, env });
    if (Object.values(seeded).some((items) => items.length > 0)) log.info({ seeded }, "applied seed");

    await services.nodes.register({
      id: nodeId,
      name: config.cluster.nodeName,
      role: config.cluster.mode,
      labels: config.cluster.labels,
      capacity: config.cluster.capacity,
      version: VERSION,
    });

    /** @type {string | null} */
    let apiUrl = null;
    /** @type {ModuleContext} */
    const ctx = {
      config,
      services,
      events,
      log,
      paths,
      nodeId,
      secrets,
      clock,
      isLeader: () => elector.isLeader(),
      leaderEpoch: () => elector.epoch(),
      verifyLeader: () => elector.verify(),
      url: () => apiUrl,
    };
    const elector = createLeaderElector(ctx);

    const modules = options.modules ?? createDefaultModules();
    const registry = createModuleRegistry({ modules, ctx });
    const server = await createApiServer({ ctx, modules });
    cleanups.push(() => server.close());
    const address = await server.listen();
    apiUrl = localUrl(config.listen.host, Number(new URL(address.url).port));
    log.info({ url: address.url, socket: address.socket, nodeId, version: VERSION }, "listening");

    await writeFileAtomic(paths.pidfile, `${process.pid}\n`, { mode: 0o600 });
    cleanups.push(() => rm(paths.pidfile, { force: true }));

    const intervals = { ...DEFAULT_INTERVALS, ...options.intervals };
    /**
     * @param {string} name
     * @param {number} ms
     * @param {() => Promise<unknown>} fn
     */
    const periodic = (name, ms, fn) => {
      timers.push(every(ms, fn, (error) => log.warn({ err: error, task: name }, "periodic task failed")));
    };
    periodic("reclaim-expired", intervals.reclaimMs, async () => {
      const result = await services.queue.reclaimExpired();
      if (result.requeued.length || result.parked.length) log.warn(result, "reclaimed jobs with expired leases");
    });
    periodic("expire-approvals", intervals.expireApprovalsMs, () => services.approvals.expireDue());
    periodic("node-heartbeat", intervals.nodeHeartbeatMs, () => services.nodes.heartbeat(nodeId));
    periodic("housekeeping", intervals.housekeepingMs, async () => {
      await services.webSessions.pruneExpired();
      await services.tokens.prune();
    });
    if (storeClock) periodic("clock-sync", intervals.clockSyncMs, () => storeClock.sync());
    if (store.driver === "postgres") {
      const stopTail = services.eventsLog.startRemoteTail({ intervalMs: intervals.eventTailMs });
      cleanups.push(async () => stopTail());
    }

    /** @param {boolean} leader */
    const onLeaderChange = (leader) => {
      log.info({ leader }, "leadership changed");
      void registry.setLeader(leader);
    };
    elector.on("change", onLeaderChange);
    cleanups.push(async () => {
      elector.off("change", onLeaderChange);
      await registry.stop();
      await elector.stop();
    });
    await elector.start();
    await registry.start();

    if (options.handleSignals ?? true) {
      let signals = 0;
      /** @param {NodeJS.Signals} signal */
      const onSignal = (signal) => {
        signals += 1;
        if (signals > 1) {
          log.warn({ signal }, "second signal, exiting now");
          process.exit(1);
        }
        void stop(signal);
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      cleanups.unshift(async () => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      });
    }

    return { ctx, config, server, url: address.url, socket: address.socket, stop };
  } catch (error) {
    await stop("startup failed");
    throw error;
  }
}
