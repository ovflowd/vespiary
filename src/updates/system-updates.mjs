import { join } from 'node:path';

import { commandFailure, minimalEnv } from '#core/process.mjs';
import { cutStart, cutText } from '#core/text.mjs';

import {
  INSTALL_COMMAND,
  MAX_ERROR_CHARS,
  SYSTEM_UPDATE_FILES,
  SYSTEM_UPDATE_REQUEST,
  SYSTEM_UPDATE_UNIT,
  SYSTEM_UPDATE_WAIT_MS,
} from './constants.mjs';
import { systemRunSchema } from './schemas.mjs';
import {
  ALLOWED_PACKAGES,
  checkPackages,
  HELPER_PROTOCOL,
} from './system-helper.mjs';
import { findPackageManager, inContainer, queryPackage } from './system.mjs';

/** @import { CommandResult } from '#core/types.d.ts' */
/** @import { InspectContext, HelperState, SystemPackage, SystemRun, SystemUpdates, UpdateRequest, UpdatesDeps } from './types.d.ts' */

/** The most a run's summary keeps, as an update's note may hold. */
const MAX_NOTE_CHARS = 1000;

/** What a run calls Node.js: apt's package, or the helper's own update. */
const NODE_PACKAGES = new Set(['node', 'nodejs']);

/** What turns the root helper on for the default user and data folder. */
export const INSTALL_HELPER = 'sudo vespiary install system-updates';

/** The user and data folder `vespiary install system-updates` assumes. */
const DEFAULT_USER = 'vespiary';
const DEFAULT_HOME = '/var/lib/vespiary';

/**
 * The command that installs the helper for a daemon, naming its user and
 * data folder when they are not the defaults.
 *
 * @param {string | null} user - The daemon's user
 * @param {string} home - Its data folder
 * @returns {string} The command
 */
export const installCommand = (user, home) =>
  [
    INSTALL_HELPER,
    ...(user && user !== DEFAULT_USER ? [`--user ${user}`] : []),
    ...(home === DEFAULT_HOME ? [] : [`--vespiary-home ${home}`]),
  ].join(' ');

/**
 * Where the daemon writes the helper's request.
 *
 * @param {string} home - The data folder
 * @returns {string} The request file
 */
export const requestPath = home => join(home, SYSTEM_UPDATE_REQUEST);

/**
 * A JSON file, or null when it is missing or not JSON.
 *
 * @param {Pick<UpdatesDeps, 'readText'>} deps - The system
 * @param {string} path - The file
 * @returns {Promise<any>} Its value, or null
 */
const readJsonOrNull = async (deps, path) => {
  try {
    const text = await deps.readText(path);

    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * Whether the root helper is installed for this daemon: its unit and config
 * are there, and the config names this user and data folder. The install
 * stores the folder with its links resolved, as the helper must find it.
 *
 * @param {Pick<UpdatesDeps, 'exists' | 'readText' | 'realpath' | 'uid'>} deps
 * - The system
 * @param {string} home - The data folder
 * @returns {Promise<HelperState>} Its state on an apt system
 */
export const helperState = async (deps, home) => {
  const config = await readJsonOrNull(deps, SYSTEM_UPDATE_FILES.config);
  const unit = await deps.exists(SYSTEM_UPDATE_FILES.unit);

  if (!config || !unit) {
    return 'missing';
  }

  let real = home;

  try {
    real = await deps.realpath(home);
  } catch {
    // Not there yet: compared as given.
  }

  const ours =
    config.version === HELPER_PROTOCOL &&
    config.request === requestPath(real) &&
    (deps.uid === null || config.uid === deps.uid);

  return ours ? 'installed' : 'mismatch';
};

/**
 * Whether the installed helper checks a release's build provenance: one an
 * older Vespiary installed does not, until root installs it again.
 *
 * @param {Pick<UpdatesDeps, 'readText'>} deps - The system
 * @param {string} [path] - The helper's package module
 * @returns {Promise<boolean>} True when it does
 */
export const helperChecksProvenance = async (
  deps,
  path = SYSTEM_UPDATE_FILES.packageRelease
) => {
  try {
    const source = await deps.readText(path);

    return source.includes("'./release-provenance.mjs'");
  } catch {
    return false;
  }
};

/**
 * The Node.js binary the installed helper switches, as its config names it.
 *
 * @param {Pick<UpdatesDeps, 'readText'>} deps - The system
 * @returns {Promise<string | null>} The binary, links unresolved, or null
 */
export const helperNodeLink = async deps => {
  const config = await readJsonOrNull(deps, SYSTEM_UPDATE_FILES.config);

  return typeof config?.node === 'string' ? config.node : null;
};

/**
 * What the helper did on its last run, or null before the first or when its
 * result file is not one.
 *
 * @param {Pick<UpdatesDeps, 'readText'>} deps - The system
 * @returns {Promise<SystemRun | null>} The run
 */
export const readLastRun = async deps => {
  const value = await readJsonOrNull(deps, SYSTEM_UPDATE_FILES.result);
  const parsed = systemRunSchema.safeParse(value);

  return parsed.success ? parsed.data : null;
};

/**
 * The allowlisted packages that are installed and have a newer candidate in
 * apt's local lists.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {Promise<SystemPackage[]>} The packages
 */
const upgradablePackages = async deps => {
  /** @type {SystemPackage[]} */
  const packages = [];

  for (const name of ALLOWED_PACKAGES) {
    const found = await queryPackage(deps, 'apt', [name]);

    if (found?.candidate && found.candidate !== found.installed) {
      packages.push({
        name,
        installed: found.installed,
        candidate: found.candidate,
      });
    }
  }

  return packages;
};

/**
 * A node's system packages as far as the root helper goes: unsupported off
 * apt and in a container, else the helper's state, what it could upgrade
 * and its last run.
 *
 * @param {InspectContext} scan - The system and data folder
 * @returns {Promise<SystemUpdates>} The state
 */
export const inspectSystemUpdates = async scan => {
  const container = await inContainer(scan.deps);
  const manager = await findPackageManager(scan.deps);

  if (container || manager !== 'apt') {
    return { helper: 'unsupported', packages: [], lastRun: null };
  }

  const helper = await helperState(scan.deps, scan.home);
  const packages = await upgradablePackages(scan.deps);
  const lastRun = await readLastRun(scan.deps);
  const install = installCommand(scan.deps.user, scan.home);

  return {
    helper,
    packages,
    lastRun,
    ...(INSTALL_COMMAND.test(install) ? { install } : {}),
  };
};

/**
 * One line on what a run did, for the update's outcome.
 *
 * @param {SystemRun} run - The run
 * @returns {string} The summary
 */
export const runSummary = run => {
  const changed = run.packages.filter(entry => entry.from !== entry.to);
  const same = run.packages.filter(entry => entry.from === entry.to);
  const parts = [
    changed.length > 0
      ? `upgraded ${changed.map(entry => `${entry.name} ${entry.from} → ${entry.to}`).join(', ')}`
      : 'upgraded nothing',
  ];

  if (same.length > 0) {
    parts.push(`unchanged: ${same.map(entry => entry.name).join(', ')}`);
  }

  if (run.skipped.length > 0) {
    parts.push(`not installed: ${run.skipped.join(', ')}`);
  }

  // A tmux server keeps running the old binary, and a newer client may not
  // speak to it: the orchestrators' sessions need a restart.
  if (changed.some(entry => entry.name === 'tmux')) {
    parts.push(
      'tmux sessions keep the old server until they restart (vespiary orchestrator restart)'
    );
  }

  if (changed.some(entry => NODE_PACKAGES.has(entry.name))) {
    parts.push('the daemon runs the old Node.js until it restarts');
  }

  return cutText(parts.join('; '), MAX_NOTE_CHARS);
};

/**
 * Starts the helper's unit, which polkit lets this user start and nothing
 * else, and waits for it; never asks for a password.
 *
 * @param {UpdatesDeps} deps - The system
 * @returns {Promise<CommandResult>} How
 * `systemctl` ended
 */
const startHelper = deps =>
  deps.run('systemctl', ['start', '--no-ask-password', SYSTEM_UPDATE_UNIT], {
    env: minimalEnv(deps.env),
    timeoutMs: SYSTEM_UPDATE_WAIT_MS,
  });

/**
 * The outcome of a run from the helper's result: this request's, or the
 * refusal the helper wrote when it could not read the request, which names
 * no request.
 *
 * @param {SystemRun | null} run - The result after the run
 * @param {{ before: SystemRun | null, id: string, failure: string }} input
 * - The result before it, the request's id and how `systemctl` ended
 * @returns {{ ok: boolean, error?: string, note?: string }} The outcome
 */
const runOutcome = (run, { before, id, failure }) => {
  if (run?.id === id) {
    return {
      ok: run.ok,
      note: runSummary(run),
      ...(run.error ? { error: cutStart(run.error, MAX_ERROR_CHARS) } : {}),
    };
  }

  const refused =
    run?.id === null &&
    run.error &&
    JSON.stringify(run) !== JSON.stringify(before);

  return {
    ok: false,
    error: cutStart(
      refused
        ? `the helper refused the request: ${run.error}`
        : `the helper left no result for this request: ${failure}`,
      MAX_ERROR_CHARS
    ),
  };
};

/**
 * Hands the root helper one request: writes the request file, starts the
 * unit and reads the helper's result, then removes the request so nothing
 * can start the unit on it again.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{ home: string, id: string, ask: { packages: string[] } | { node: string } }}
 * input - The data folder, the request's id and what it asks for
 * @returns {Promise<{ run: SystemRun | null, outcome: { ok: boolean, error?: string, note?: string } }>}
 * The helper's result and the outcome
 */
const askHelper = async (deps, { home, id, ask }) => {
  const path = requestPath(home);
  const before = await readLastRun(deps);

  await deps.writePrivate(
    path,
    `${JSON.stringify({ version: HELPER_PROTOCOL, id, ...ask })}\n`
  );

  let started;

  try {
    started = await startHelper(deps);
  } finally {
    await deps.removeFile(path);
  }

  const run = await readLastRun(deps);

  return {
    run,
    outcome: runOutcome(run, { before, id, failure: commandFailure(started) }),
  };
};

/**
 * Asks the root helper to upgrade a request's packages. Only allowlisted
 * names are written; the helper checks them again, and that they are
 * installed.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{ home: string, request: UpdateRequest }} input - The data folder
 * and the request
 * @returns {Promise<{ ok: boolean, error?: string, note?: string }>} The
 * outcome
 */
export const runSystemUpdate = async (deps, { home, request }) => {
  const packages = checkPackages(
    (request.packages ?? []).map(entry => entry.name)
  );
  const { outcome } = await askHelper(deps, {
    home,
    id: request.id,
    ask: { packages },
  });

  return outcome;
};

/**
 * Asks the root helper to update Node.js to the request's version, which it
 * downloads and checks itself.
 *
 * @param {UpdatesDeps} deps - The system
 * @param {{ home: string, request: UpdateRequest }} input - The data folder
 * and the request
 * @returns {Promise<{ ok: boolean, to: string | null, error?: string, note?: string }>}
 * The outcome, with the version now on disk
 */
export const runNodeUpdate = async (deps, { home, request }) => {
  const { run, outcome } = await askHelper(deps, {
    home,
    id: request.id,
    ask: { node: request.version },
  });
  const to = run?.id === request.id ? (run.packages[0]?.to ?? null) : null;

  return { ...outcome, to: to || null };
};
