import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import {
  loadBootstrapConfig,
  writeBootstrapConfig,
} from '#config/bootstrap.mjs';
import { createLogger } from '#core/logger.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { mockHookHost } from '#test/hook-host.mjs';

mockHookHost();

/**
 * @import {
 *   AdminRequestInit,
 *   TestDaemon,
 *   TestDaemonOptions,
 * } from '#test/types.d.ts'
 */

/**
 * Sends a request over the daemon's unix socket, encoding a non-string body as
 * JSON.
 *
 * @param {string} socket - The daemon's socket path
 * @param {string} path - Request path, such as `/api/v1/status`
 * @param {AdminRequestInit} init - Method, headers and body
 * @returns {Promise<Response>} The daemon's response
 */
const adminFetch = (socket, path, init) => {
  const headers = { ...init.headers };
  let body;

  if (init.body !== undefined) {
    body =
      typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
    headers['content-type'] ??= 'application/json';
  }

  return socketFetch(socket, path, { method: init.method, headers, body });
};

/**
 * Starts a daemon in a temp VESPIARY_HOME with sqlite, a random TCP port and a
 * silent logger.
 *
 * @param {TestDaemonOptions} [options] - Environment, modules, seed and timer
 * overrides
 * @returns {Promise<TestDaemon>} The running daemon with request helpers,
 * disposable with `await using`
 */
export const startTestDaemon = async (options = {}) => {
  await using resources = new AsyncDisposableStack();
  const home = await tempDaemonHome();
  resources.use(home);
  if (options.nodeId) {
    await writeFile(join(home.path, 'node-id'), options.nodeId, {
      mode: 0o600,
    });
  }
  // CLI clients reading the home need the same endpoint.
  if (
    process.platform !== 'win32' &&
    home.socket !== join(home.path, 'run', 'vespiary.sock')
  ) {
    await writeBootstrapConfig(join(home.path, 'config.yaml'), {
      socket: home.socket,
    });
  }
  const env = {
    ...options.env,
    VESPIARY_HOME: home.path,
    VESPIARY_LISTEN_HOST: '127.0.0.1',
    VESPIARY_LISTEN_PORT: '0',
  };
  const loaded = await loadBootstrapConfig({ env, hostname: options.hostname });
  const config = {
    ...loaded,
    ...(options.seed && { seed: options.seed }),
    ...(options.files && { files: options.files }),
  };

  const daemon = await startDaemon({
    env,
    config,
    log: options.log ?? createLogger({ level: 'silent' }),
    modules: options.modules ?? [],
    handleSignals: false,
    intervals: options.intervals,
    queue: options.queue,
  });
  const lifetime = resources.move();

  /**
   * Stops the daemon and deletes its home.
   *
   * @returns {Promise<void>}
   */
  const stop = async () => {
    try {
      await daemon.stop();
    } finally {
      dropJail(daemon.ctx.paths);
      await lifetime.disposeAsync();
    }
  };

  return {
    url: daemon.url,
    socket: daemon.socket,
    home: home.path,
    daemon,
    services: daemon.ctx.services,
    adminFetch: (path, init = {}) => adminFetch(daemon.socket, path, init),
    httpFetch(path, { token, ...init } = {}) {
      const headers = new Headers(init.headers);

      if (token) {
        headers.set('authorization', `Bearer ${token}`);
      }

      return fetch(`${daemon.url}${path}`, { ...init, headers });
    },
    stop,
    [Symbol.asyncDispose]: stop,
  };
};

/**
 * Reads a JSON response, checking its status.
 *
 * @param {Response} response - The response
 * @param {number} status - The status it must have
 * @returns {Promise<any>} The body
 */
export const expectJson = async (response, status) => {
  const text = await response.text();
  assert.equal(response.status, status, text);

  return text ? JSON.parse(text) : null;
};

/**
 * Approves an approval as an owner.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} ref - The approval
 * @returns {Promise<void>}
 */
export const approve = async (d, ref) => {
  await d.services.approvals.decide(ref, {
    approve: true,
    by: 'owner',
    via: 'test',
    roles: ['owner'],
  });
};

/**
 * Starts a dashboard session for an owner and returns a POST helper.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} personId - The owner's id
 * @returns {Promise<(path: string, body?: unknown) => Promise<{status: number, body: any}>>} Session requests
 */
export const ownerPost = async (d, personId) => {
  const credentialId = `cred-${personId}`;
  const existing = await d.services.webSessions.getCredential(credentialId);
  if (!existing) {
    await d.services.webSessions.addCredential({
      id: credentialId,
      userLabel: 'Laptop',
      personId,
      publicKey: new Uint8Array([1]),
    });
  }
  const session = await d.services.webSessions.create({
    credentialId,
    ttlMs: 3600000,
  });
  return async (path, body) => {
    const response = await d.httpFetch(`/api/v1${path}`, {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE_INSECURE}=${session.sessionId}`,
        origin: new URL(d.url).origin,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return { status: response.status, body: data };
  };
};
