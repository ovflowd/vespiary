import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadBootstrapConfig } from "../../src/config/bootstrap.js";
import { createLogger } from "../../src/core/logger.js";
import { socketFetch } from "../../src/core/socket-fetch.js";
import { startDaemon } from "../../src/daemon.js";

/**
 * @typedef {object} TestDaemon
 * @property {string} url                      http://127.0.0.1:<random port>
 * @property {string} socket                   unix socket path (admin role)
 * @property {string} home
 * @property {import('../../src/daemon.js').Daemon} daemon
 * @property {import('../../src/services/index.js').Services} services
 * @property {(path: string, init?: { method?: string, headers?: Record<string, string>, body?: unknown }) => Promise<Response>} adminFetch
 *   request over the unix socket; a non-string `body` is sent as JSON
 * @property {(path: string, init?: RequestInit & { token?: string }) => Promise<Response>} httpFetch
 *   request over TCP, optionally with a bearer token
 * @property {() => Promise<void>} stop       stops the daemon and deletes the temp home
 */

/**
 * Starts a daemon in a temp VESPIARY_HOME with sqlite, a random TCP port and a silent logger.
 * @param {{ env?: Record<string, string>, modules?: import('../../src/modules.js').Module[],
 *   seed?: import('../../src/config/bootstrap.js').BootstrapConfig['seed'],
 *   intervals?: Partial<typeof import('../../src/daemon.js').DEFAULT_INTERVALS>,
 *   queue?: import('../../src/services/queue.js').QueueOptions }} [options]
 * @returns {Promise<TestDaemon>}
 */
export async function startTestDaemon(options = {}) {
  // Short base path: unix socket paths are limited to ~107 bytes.
  const home = await mkdtemp(join(tmpdir(), "vsp-"));
  const env = { ...options.env, VESPIARY_HOME: home, VESPIARY_LISTEN_HOST: "127.0.0.1", VESPIARY_LISTEN_PORT: "0" };
  const loaded = await loadBootstrapConfig({ env });
  const config = options.seed ? { ...loaded, seed: options.seed } : loaded;
  const daemon = await startDaemon({
    env,
    config,
    log: createLogger({ level: "silent" }),
    modules: options.modules ?? [],
    handleSignals: false,
    intervals: options.intervals,
    queue: options.queue,
  });
  return {
    url: daemon.url,
    socket: daemon.socket,
    home,
    daemon,
    services: daemon.ctx.services,
    adminFetch(path, init = {}) {
      const headers = { ...init.headers };
      let body;
      if (init.body !== undefined) {
        body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
        headers["content-type"] ??= "application/json";
      }
      return socketFetch(daemon.socket, path, { method: init.method, headers, body });
    },
    httpFetch(path, init = {}) {
      const { token, ...rest } = init;
      const headers = new Headers(rest.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetch(`${daemon.url}${path}`, { ...rest, headers });
    },
    async stop() {
      await daemon.stop();
      await rm(home, { recursive: true, force: true });
    },
  };
}
