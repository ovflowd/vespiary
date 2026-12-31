import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';

import { webHeaders } from '#api/auth/__tests__/session-case.mjs';
import {
  loadBootstrapConfig,
  writeBootstrapConfig,
} from '#config/bootstrap.mjs';
import { createLogger } from '#core/logger.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';
import { dropJail } from '#executor/git-jail/index.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { SQLITE_FILE_MODE } from '#store/constants.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { mockHookHost } from '#test/hook-host.mjs';
import { migratedDatabase } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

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
  // Else every start runs all migrations, which took most of its time.
  if (config.store.driver === 'sqlite') {
    const database = await migratedDatabase();
    await writeFile(config.store.url, database, {
      mode: SQLITE_FILE_MODE,
      flag: 'wx',
    });
  }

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
    via: 'socket',
    roles: ['owner'],
  });
};

/** @typedef {(path: string, body?: unknown) => Promise<{status: number, body: any}>} SessionPost */

/** How long a session of these helpers lives. */
const SESSION_MS = 3600000;

/**
 * What a browser sends with a session's cookie.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} sessionId - The raw session id
 * @returns {Record<'cookie' | 'x-vespiary-key' | 'origin', string>} The headers
 */
const sessionHeaders = (d, sessionId) => ({
  ...webHeaders(d.services, sessionId),
  origin: new URL(d.url).origin,
});

/**
 * Starts a dashboard session of a person, with a passkey if they have none.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} personId - The person's id
 * @returns {Promise<{ sessionId: string, headers: ReturnType<typeof sessionHeaders> }>}
 * The raw session id, and the headers their browser sends
 */
export const signIn = async (d, personId) => {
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
  const { sessionId } = await d.services.webSessions.create({
    credentialId,
    ttlMs: SESSION_MS,
  });
  return { sessionId, headers: sessionHeaders(d, sessionId) };
};

/**
 * Starts a dashboard session for an owner.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} personId - The owner's id
 * @returns {Promise<{ post: SessionPost, confirm: () => Promise<void> }>}
 * Session requests, and what a passkey confirmation does to the session: it
 * goes on with a new cookie
 */
export const ownerSession = async (d, personId) => {
  let { sessionId, headers } = await signIn(d, personId);
  /** @type {SessionPost} */
  const post = async (path, body) => {
    const response = await d.httpFetch(`/api/v1${path}`, {
      method: 'POST',
      headers: {
        ...headers,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return { status: response.status, body: data };
  };
  /** Gives the session its new cookie. */
  const confirm = async () => {
    const renewed = await d.services.webSessions.confirm(sessionId, {
      personId,
      ttlMs: SESSION_MS,
    });
    assert.ok(renewed);
    ({ sessionId } = renewed);
    headers = sessionHeaders(d, sessionId);
  };

  return { post, confirm };
};

/**
 * Starts a dashboard session for an owner and returns a POST helper.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} personId - The owner's id
 * @returns {Promise<SessionPost>} Session requests
 */
export const ownerPost = async (d, personId) => {
  const { post } = await ownerSession(d, personId);

  return post;
};

/**
 * Queues a job with an output on disk.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} project - Its project
 * @param {string} output - What its output holds
 * @returns {Promise<{ id: string, file: string }>} The job and its output
 */
export const jobWithOutput = async (d, project, output) => {
  const job = await d.services.queue.enqueue(
    { project, title: 'logged', prompt: 'p' },
    { by: 'test' }
  );
  const files = d.services.jobs.files(job.id);
  await mkdir(files.dir, { recursive: true });
  await writeFile(files.output, output);

  return { id: job.id, file: files.output };
};

/**
 * Asks for an upgrade the daemon refuses and never closes the client's side,
 * then waits for the daemon to drop the connection, which its shutdown would
 * wait for.
 *
 * @param {TestDaemon} d - The running daemon
 * @param {string} path - The path
 * @returns {Promise<number>} The status it was refused with
 */
export const refusedUpgrade = async (d, path) => {
  const accepted = once(d.daemon.server.app.server, 'connection');
  const { port } = new URL(d.url);
  const raw = connect({ port: Number(port), allowHalfOpen: true });

  try {
    raw.write(
      `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
    );
    const [connection] = await accepted;
    const [answer] = await once(raw, 'data');
    await waitUntil(() => connection.destroyed, {
      what: `the daemon to drop ${path}`,
    });

    return Number(String(answer).split(' ')[1]);
  } finally {
    raw.destroy();
  }
};
