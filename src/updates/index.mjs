import { constants } from 'node:fs';
import { access, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { which } from '#cli/system.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { writeFileAtomic } from '#core/atomic-write.mjs';
import { unavailable } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { currentUserName, runCommand } from '#core/process.mjs';
import { every } from '#core/schedule.mjs';
import { VERSION } from '#core/version.mjs';
import { runAgentInstall } from '#providers/installers.mjs';

import {
  FETCH_TIMEOUT_MS,
  FIRST_SCAN_DELAY_MS,
  SCAN_INTERVAL_MS,
  SYNC_MS,
  TICK_MS,
} from './constants.mjs';
import { rolloutTick } from './rollout/index.mjs';
import { registerUpdatesRoutes } from './routes.mjs';
import { UpdatesRunner } from './runner.mjs';
import { forgetNode } from './state.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { InstallResult, InstallStep } from '#cli/types.d.ts' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { JsonResponse, UpdatesDeps } from './types.d.ts' */

/**
 * @typedef {object} UpdatesModuleOptions
 * @property {Partial<UpdatesDeps>} [deps] - Stand-ins for the system, for
 * tests
 * @property {number} [scanIntervalMs] - 0 disables every timer (tests drive
 * the module through its routes)
 * @property {number} [tickMs] - How often to look for work
 * @property {number} [syncMs] - How often a satellite syncs
 * @property {number} [firstScanDelayMs] - How long after start the first
 * scan waits
 */

/** The request headers of every lookup: JSON, and no credentials. */
const LOOKUP_HEADERS = Object.freeze({
  accept: 'application/json',
  'user-agent': `vespiary/${VERSION}`,
});

/** The response headers a lookup keeps: GitHub's rate limit. */
const KEPT_HEADERS = [
  'retry-after',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
];

/**
 * Starts a lookup with a fresh timeout and refuses redirects.
 * @param {string} url - Lookup URL
 * @param {RequestInit} [options] - JSON POST fields, when posting
 * @returns {Promise<Response>} The response
 */
const lookup = (url, options) =>
  fetch(url, {
    redirect: 'error',
    headers: LOOKUP_HEADERS,
    ...options,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

/**
 * Fetches a JSON document with a timeout and no credentials.
 *
 * @param {string} url - The URL
 * @returns {Promise<unknown>} The decoded body
 */
const fetchJson = async url => {
  const response = await lookup(url);

  if (!response.ok) {
    throw unavailable(`${url} answered ${response.status}`);
  }

  const body = await response.json();

  return body;
};

/**
 * Fetches a JSON document with a timeout and no credentials, and returns the
 * status and rate limit headers with it whatever the status, so the caller
 * can tell "none yet" and "slow down" from a failure.
 *
 * @param {string} url - The URL
 * @returns {Promise<JsonResponse>} The status, kept headers and body
 */
const fetchResponse = async url => {
  const response = await lookup(url);
  /** @type {Record<string, string>} */
  const headers = {};

  for (const name of KEPT_HEADERS) {
    const value = response.headers.get(name);

    if (value !== null) {
      headers[name] = value;
    }
  }

  const text = await response.text();
  let body = null;

  try {
    body = JSON.parse(text);
  } catch {
    // An error page that is not JSON: the status says enough.
  }

  return { status: response.status, headers, body };
};

/**
 * Posts a JSON document and decodes the JSON answer, with a timeout and no
 * credentials.
 *
 * @param {string} url - The URL
 * @param {unknown} body - The document
 * @returns {Promise<unknown>} The decoded answer
 */
const postJson = async (url, body) => {
  const response = await lookup(url, {
    method: 'POST',
    headers: { ...LOOKUP_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw unavailable(`${url} answered ${response.status}`);
  }

  const answer = await response.json();

  return answer;
};

/**
 * Whether this process may write a path.
 *
 * @param {string} path - The path
 * @returns {Promise<boolean>} True when writable
 */
const writable = async path => {
  try {
    await access(path, constants.W_OK);

    return true;
  } catch {
    return false;
  }
};

/**
 * Runs one agent CLI install step and reports its outcome.
 *
 * @param {InstallStep} step - The step
 * @param {NodeJS.ProcessEnv} env - Its environment
 * @returns {Promise<InstallResult>} The outcome
 */
const install = async (step, env) => {
  const [result] = await runAgentInstall([step], { env });

  if (!result) {
    throw unavailable('the install did not run');
  }

  return result;
};

/**
 * Reads a UTF-8 file.
 *
 * @param {string} path - The file
 * @returns {Promise<string>} Its text
 */
const readText = path => readFile(path, 'utf8');

/**
 * Writes a file only this user may read, in a folder only it may enter.
 *
 * @param {string} path - The file
 * @param {string} text - Its contents
 * @returns {Promise<void>}
 */
const writePrivate = (path, text) =>
  writeFileAtomic(path, text, { mode: 0o600 });

/**
 * Removes a file, when it is there.
 *
 * @param {string} path - The file
 * @returns {Promise<void>}
 */
const removeFile = path => rm(path, { force: true });

/**
 * The real system.
 *
 * @returns {UpdatesDeps} The dependencies
 */
export const defaultUpdatesDeps = () => ({
  env: process.env,
  execPath: process.execPath,
  argv0: process.argv0,
  packageRoot: join(import.meta.dirname, '../..'),
  runningVersion: VERSION,
  runningNode: process.versions.node,
  uid: process.getuid?.() ?? null,
  user: currentUserName(),
  fetchJson,
  fetchResponse,
  postJson,
  run: runCommand,
  which,
  realpath,
  writable,
  exists: pathExists,
  readText,
  listDir: readdir,
  writePrivate,
  removeFile,
  install,
});

/**
 * Starts the timers of a node: the first scan soon after start, a scan every
 * interval, the work loop and, on a satellite, the sync.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {UpdatesRunner} runner - The runner
 * @param {UpdatesModuleOptions & { scanIntervalMs: number }} options - The
 * timings
 * @returns {NodeJS.Timeout[]} The timers
 */
const startTimers = (ctx, runner, options) => {
  /**
   * Logs what a round threw.
   *
   * @param {unknown} error - The error
   * @returns {void}
   */
  const onError = error => ctx.log.warn({ err: error }, 'updates round failed');
  /**
   * The first scan after start.
   *
   * @returns {Promise<void>}
   */
  const firstScan = async () => {
    try {
      await runner.scan(ctx, false);
    } catch (error) {
      onError(error);
    }
  };
  const first = setTimeout(
    () => void firstScan(),
    options.firstScanDelayMs ?? FIRST_SCAN_DELAY_MS
  );

  first.unref();

  const timers = [
    first,
    every(options.scanIntervalMs, () => runner.scan(ctx, false), onError),
    every(options.tickMs ?? TICK_MS, () => runner.tick(ctx), onError),
    every(options.tickMs ?? TICK_MS, () => rolloutTick(ctx), onError),
  ];

  if (getRemoteQueue(ctx)) {
    timers.push(
      every(options.syncMs ?? SYNC_MS, () => runner.sync(ctx), onError)
    );
  }

  return timers;
};

/**
 * Forgets the updates of a node that left the cluster; failures are logged.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} nodeId - The node
 * @returns {Promise<void>}
 */
const forget = async (ctx, nodeId) => {
  try {
    await forgetNode(ctx.services, nodeId);
  } catch (error) {
    ctx.log.warn({ err: error, nodeId }, 'forgetting a node failed');
  }
};

/**
 * Updates, on every node: each node reports the versions of its agent CLIs,
 * system tools and Vespiary against the latest releases, and applies agent
 * CLI updates the owner asks for, inside prefixes the daemon owns. Satellites
 * sync their report and requests with the primary.
 *
 * @param {UpdatesModuleOptions} [options] - Test seams and timings
 * @returns {Module & { runner: UpdatesRunner }} The module
 */
export const createUpdatesModule = (options = {}) => {
  const runner = new UpdatesRunner({
    ...defaultUpdatesDeps(),
    ...options.deps,
  });
  const scanIntervalMs = options.scanIntervalMs ?? SCAN_INTERVAL_MS;
  /** @type {NodeJS.Timeout[]} */
  let timers = [];
  /** @type {(() => void) | null} */
  let unsubscribe = null;

  return {
    name: 'updates',
    runner,

    /**
     * Schedules scans, the work loop and, on a satellite, the sync, and
     * forgets the updates of a node that leaves the cluster.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      unsubscribe = ctx.events.on('node.left', event => {
        void forget(ctx, String(event.data.nodeId));
      });

      if (scanIntervalMs > 0) {
        timers = startTimers(ctx, runner, { ...options, scanIntervalMs });
      }
    },

    /**
     * Cancels the timers and the subscription; an install in flight
     * finishes on its own.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      unsubscribe?.();
      unsubscribe = null;

      for (const timer of timers) {
        clearTimeout(timer);
      }

      timers = [];
    },

    /**
     * The updates routes.
     *
     * @param {FastifyInstance} app - The /api/v1 scope
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    routes: async (app, ctx) => registerUpdatesRoutes(app, ctx, runner),
  };
};
