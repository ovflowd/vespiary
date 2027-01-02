import { lstat, writeFile } from 'node:fs/promises';

import { conflict, invalid } from '#core/errors.mjs';
import { isNotFound, openNoFollow } from '#core/file-entry.mjs';

import { ALIVE_UNIT_STATES, INACTIVE_UNIT } from '../constants.mjs';
import { ciUnit, runnerLayout } from '../manifest.mjs';
import { renderCiEnv } from './environment.mjs';
import { takeEvents } from './jobs.mjs';
import { githubInstall } from './slot-scripts.mjs';

/** @import { BigIntStats } from 'node:fs' */
/** @import { Logger } from 'pino' */
/**
 * @import {
 *   ReconcilerDeps,
 *   RunnerManifest,
 *   UnitState,
 * } from '../types.d.ts'
 */
/**
 * @import {
 *   CiHost,
 *   CiStart,
 *   CleanupRecord,
 *   GithubClient,
 *   GithubScope,
 *   HookEvent,
 * } from './types.d.ts'
 */

/**
 * Fingerprints a publication of root's receipt. Root renames a new file
 * over the old one, so even identical reports have different identities.
 *
 * @param {BigIntStats} info - The receipt's metadata
 * @returns {string} The identity, compared only for equality
 */
const receiptId = info => String(info.ino);

/**
 * Creates the empty cleanup start, or resumes one left before dispatch.
 *
 * @param {string} file - The slot's start file
 * @returns {Promise<void>}
 */
const stageCleanup = async file => {
  try {
    await writeFile(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') {
      throw error;
    }

    const info = await lstat(file);

    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o600 ||
      info.nlink !== 1 ||
      info.size !== 0
    ) {
      throw error;
    }
  }
};

/**
 * Reads what the last cleanup of a slot recorded.
 *
 * @param {string} path - The state file root writes
 * @returns {Promise<CleanupRecord | null>} The outcome, or null when none was
 * recorded
 */
const readCleanup = async path => {
  try {
    const opened = await openNoFollow(path, 'file');

    if (!opened) {
      return null;
    }

    await using handle = opened.handle;
    const buffer = Buffer.alloc(Math.min(opened.size, 512));

    await handle.read(buffer, 0, buffer.length, 0);
    const match = /^(ok|failed) (\d+) ?([\w -]*)$/.exec(
      buffer.toString('utf8').trim()
    );

    if (!match || !Number.isSafeInteger(Number(match[2]) * 1000)) {
      return null;
    }

    const info = await handle.stat({ bigint: true });

    return {
      receipt: receiptId(info),
      ok: match[1] === 'ok',
      at: Number(match[2]) * 1000,
      detail: (match[3] ?? '').trim(),
    };
  } catch {
    return null;
  }
};

/**
 * Applies the pool's CPU and memory limits, or the install's when the pool
 * sets none, to a slot's unit and to its user's slice, where its rootless
 * Docker runs. Set before every start, so an option that was unset goes back
 * to the install's value. The current limits stay when this fails.
 *
 * @param {ReconcilerDeps} deps - The driver
 * @param {{ manifest: RunnerManifest, n: number, start: CiStart,
 * log: Logger }} target - The install, the slot, its start and the log
 * @returns {Promise<void>}
 */
const limit = async (deps, { manifest, n, start, log }) => {
  const install = githubInstall(manifest);
  const memory = start.memory ?? install.memoryMax;
  const cpu = start.cpu ?? install.cpuQuota;
  const properties = [
    ...(memory ? [`MemoryMax=${memory}`] : []),
    ...(cpu ? [`CPUQuota=${cpu}`] : []),
  ];
  const uid = install.slots.find(item => item.n === n)?.uid;

  if (properties.length === 0 || !deps.driver.setProperties) {
    return;
  }

  for (const unit of [ciUnit(n), ...(uid ? [`user-${uid}.slice`] : [])]) {
    try {
      await deps.driver.setProperties(unit, properties);
    } catch (error) {
      log.warn({ err: error, unit }, 'setting runner limits failed');
    }
  }
};

/**
 * The GitHub slots of an install, or an error naming one that is not.
 *
 * @param {RunnerManifest} manifest - The install
 * @param {number} n - The slot
 * @returns {void}
 */
export const requireCiSlot = (manifest, n) => {
  if (!githubInstall(manifest).slots.some(slot => slot.n === n)) {
    throw invalid(`slot ${n} is not a GitHub Actions slot of this node`);
  }
};

/**
 * Starts a slot with one start: writes it to a file only the daemon and
 * root read (root's `slot-credential` takes it from there), applies the
 * limits and starts the unit. A slot whose unit still runs is refused, so a
 * second start never replaces a runner that holds a registration.
 *
 * @param {ReconcilerDeps} deps - systemd and files
 * @param {{ manifest: RunnerManifest, n: number, start: CiStart,
 * log: Logger, marker?: { path: string, id: string } }} target - The
 * install, the slot, its start, the log, and where to note the id of a
 * satellite's start once the unit started
 * @returns {Promise<string | null | undefined>} The receipt at dispatch
 * for a cleanup retry, null if absent, or undefined for a runner start
 */
const dispatch = async (deps, target) => {
  const { manifest, n, start } = target;

  requireCiSlot(manifest, n);

  const unit = ciUnit(n);
  const states = await deps.driver.show([unit]);
  const state = states.get(unit) ?? INACTIVE_UNIT;

  if (ALIVE_UNIT_STATES.has(state.activeState)) {
    throw conflict(`GitHub Actions slot ${n} still runs`);
  }

  const file = runnerLayout(manifest).ciEnv(n);
  const env = start.cleanupOnly ? null : renderCiEnv(start);
  let before;

  if (env === null) {
    const worker = await deps.host.workerAlive(n);

    if (
      !states.has(unit) ||
      !['inactive', 'failed'].includes(state.activeState) ||
      state.mainPid !== 0 ||
      worker
    ) {
      throw conflict(`GitHub Actions slot ${n} is not idle for cleanup`);
    }

    // slot-credential refuses an empty file in ExecStartPre. systemd then
    // runs only ExecStopPost, under the same unit lock as a normal start.
    // Never replace a pending start or follow a link at its path.
    const info = await lstat(runnerLayout(manifest).ciState(n), {
      bigint: true,
    }).catch(error => {
      if (isNotFound(error)) {
        return null;
      }

      throw error;
    });
    before = info ? receiptId(info) : null;
    await stageCleanup(file);
  }

  const marker = target.marker;

  try {
    if (env !== null) {
      await deps.files.write(file, env, 0o600);
      await limit(deps, target);
    }

    if (state.activeState === 'failed') {
      await deps.driver.resetFailed(unit);
    }

    await deps.driver.start(unit);
  } catch (error) {
    await deps.files.remove(file);

    throw error;
  }

  if (marker) {
    // Once it runs: a start lost between the two is refused when resent,
    // and the primary deletes its registration, as for any failed start.
    await deps.files.write(marker.path, `${marker.id}\n`, 0o600);
  }

  return before;
};

const starting = new Set();

/**
 * Serializes local dispatch so only a later call can resume a staged file.
 *
 * @type {typeof dispatch}
 */
export const startCiSlot = async (deps, target) => {
  const file = runnerLayout(target.manifest).ciEnv(target.n);

  if (starting.has(file)) {
    throw conflict(`GitHub Actions slot ${target.n} has a start in progress`);
  }

  starting.add(file);

  try {
    const before = await dispatch(deps, target);

    return before;
  } finally {
    starting.delete(file);
  }
};

/**
 * The slots of a GitHub pool on this node: its systemd units, the files
 * root and the job hooks write, and the runner cache.
 *
 * @param {ReconcilerDeps} deps - systemd, files and the host
 * @param {RunnerManifest} manifest - The install, with GitHub slots
 * @param {Logger} log - The log
 * @returns {CiHost} The host
 */
export const localCiHost = (deps, manifest, log) => {
  const layout = runnerLayout(manifest);
  const install = githubInstall(manifest);

  return {
    install,
    /**
     * The slots' units, by slot.
     *
     * @param {number[]} slots - The slots
     * @returns {Promise<Map<number, UnitState>>} Their units
     */
    async units(slots) {
      const states = await deps.driver.show(slots.map(n => ciUnit(n)));

      return new Map(
        slots.map(n => [n, states.get(ciUnit(n)) ?? INACTIVE_UNIT])
      );
    },
    /**
     * Free bytes on the runners' filesystem.
     *
     * @returns {Promise<number | null>} The bytes
     */
    diskFree: () => deps.host.diskFree(layout.root),
    /**
     * A slot's hook events, read and deleted.
     *
     * @param {number} n - The slot
     * @returns {Promise<HookEvent[]>} The events
     */
    events: n => takeEvents(layout.root, n),
    /**
     * What a slot's last cleanup recorded.
     *
     * @param {number} n - The slot
     * @returns {Promise<CleanupRecord | null>} The record
     */
    cleanup: n => readCleanup(layout.ciState(n)),
    /**
     * Whether a slot runs a job.
     *
     * @param {number} n - The slot
     * @returns {Promise<boolean>} True when it does
     */
    workerAlive: n => deps.host.workerAlive(n),
    /**
     * The memory a slot uses.
     *
     * @param {number} n - The slot
     * @returns {Promise<number | null>} The bytes
     */
    memoryOf: n => deps.host.memoryOf(n),
    /**
     * Keeps the newest verified runner in this node's cache.
     *
     * @param {GithubClient} client - The pool's client
     * @param {GithubScope} scope - Its scope
     * @returns {Promise<string>} The version
     */
    ensureRunner: (client, scope) =>
      deps.host.ensureRunner({
        root: layout.root,
        client,
        scope,
        arch: install.arch,
      }),
    /**
     * Starts a slot.
     *
     * @param {number} n - The slot
     * @param {CiStart} start - Its start
     * @returns {Promise<string | null | undefined>} The prior receipt for
     * a cleanup retry
     */
    start: (n, start) => startCiSlot(deps, { manifest, n, start, log }),
    /**
     * Stops a slot.
     *
     * @param {number} n - The slot
     * @returns {Promise<void>}
     */
    stop: n => deps.driver.stop(ciUnit(n)),
  };
};
