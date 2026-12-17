import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { hasErrorCode } from '#core/errors.mjs';
import { formatHost } from '#core/net.mjs';
import { resolveHome } from '#core/paths.mjs';
import { shellQuote } from '#core/shell.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';

import {
  DAEMON_POLL_MS,
  HEALTH_TIMEOUT_MS,
  LOCAL_LISTEN_HOSTS,
} from '../constants.mjs';

/** @import { Client, Listen } from '../types.d.ts' */
/** @import { SetupCodeResult } from './types.d.ts' */

/**
 * The prefix that points a printed `vespiary ...` command at this home when
 * it is not the default one.
 *
 * @param {string} home - The data directory
 * @param {NodeJS.ProcessEnv} env - The environment
 * @returns {string} `VESPIARY_HOME=<home> `, or empty for the default home
 */
export const homePrefix = (home, env) =>
  resolve(resolveHome({ ...env, VESPIARY_HOME: undefined })) === home
    ? ''
    : `VESPIARY_HOME=${shellQuote(home)} `;

/**
 * The dashboard URL: the public one, else the listen address. WebAuthn
 * accepts `localhost` as a secure context but never an IP address as the
 * relying party id, so local addresses become `localhost`.
 *
 * @param {Listen} listen - The API's listen address
 * @param {string | undefined} publicUrl - The public dashboard URL, if any
 * @returns {string} The URL, with a trailing slash
 */
export const dashboardUrl = (listen, publicUrl) => {
  if (publicUrl) {
    return publicUrl.endsWith('/') ? publicUrl : `${publicUrl}/`;
  }

  const host = LOCAL_LISTEN_HOSTS.has(listen.host)
    ? 'localhost'
    : formatHost(listen.host);

  return `http://${host}:${listen.port}/`;
};

/**
 * A fresh setup code, or `{ completed: true }` once the first passkey exists
 * (the daemon answers 409 then).
 *
 * @param {Client} client - The daemon
 * @returns {Promise<SetupCodeResult>} The code, or that setup is complete
 */
export const requestSetupCode = async client => {
  try {
    const created = await client.post('/auth/setup-code');

    return {
      completed: false,
      code: created.code,
      expiresAt: created.expiresAt,
    };
  } catch (error) {
    if (hasErrorCode(error, 'E_CONFLICT')) {
      return { completed: true };
    }

    throw error;
  }
};

/**
 * Whether a daemon answers `/healthz` on a unix socket.
 *
 * @param {string} socket - The socket path
 * @returns {Promise<boolean>} True when it answers healthy
 */
export const daemonAnswers = async socket => {
  try {
    const response = await socketFetch(socket, '/healthz', {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });

    await response.body?.cancel();

    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Polls a socket until the daemon answers or the time is up.
 *
 * @param {string} socket - The socket path
 * @param {number} timeoutMs - How long to wait
 * @returns {Promise<boolean>} True when it answered in time
 */
export const waitForDaemon = async (socket, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const answers = await daemonAnswers(socket);

    if (answers || Date.now() > deadline) {
      return answers;
    }

    await sleep(DAEMON_POLL_MS);
  }
};
