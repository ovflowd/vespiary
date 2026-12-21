// The root helper of `vespiary install system-updates`. The install copies
// this file and the modules it imports, as they are, to a root-owned folder and
// runs it from a oneshot unit, so they import nothing but Node.js and each
// other: a package the daemon's user can write must never run as root. It
// accepts only allowlisted packages, a Node.js release of the installed
// major line or a verified Vespiary release.

import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { replacePackage } from './package-release.mjs';
import { updateNode } from './system-helper-node.mjs';
import { downloadFile, runLogged } from './system-helper-release.mjs';
import {
  HELPER_PROTOCOL,
  HelperError,
  readRequest,
} from './system-helper-request.mjs';

export { aptEnv, runLogged } from './system-helper-release.mjs';
export {
  HELPER_PROTOCOL,
  HelperError,
  readRequest,
  ALLOWED_PACKAGES,
  MAX_REQUEST_BYTES,
  checkRequestStat,
  parseRequest,
  checkPackages,
} from './system-helper-request.mjs';

/** How long `apt-get update` and the upgrade may take. */
export const APT_UPDATE_TIMEOUT_MS = 10 * 60_000;
export const APT_INSTALL_TIMEOUT_MS = 20 * 60_000;

/** How long apt waits for another apt or unattended-upgrades to finish. */
const LOCK_WAIT_SECONDS = 300;

const APT_GET = '/usr/bin/apt-get';
const DPKG_QUERY = '/usr/bin/dpkg-query';

/**
 * The two apt commands of a run: refresh the lists, then upgrade the
 * packages given, keeping changed config files. apt may install or upgrade
 * the dependencies a new version needs, but `--no-remove` makes it stop
 * rather than remove a package, and `--only-upgrade` rather than install one
 * of those asked for that is not there.
 *
 * @param {string[]} packages - Installed, allowlisted packages
 * @returns {{ step: string, argv: string[], timeoutMs: number }[]} The
 * commands
 */
export const aptCommands = packages => {
  const lock = ['-o', `DPkg::Lock::Timeout=${LOCK_WAIT_SECONDS}`];

  return [
    {
      step: 'apt-get update',
      argv: [APT_GET, '-q', ...lock, 'update'],
      timeoutMs: APT_UPDATE_TIMEOUT_MS,
    },
    {
      step: 'apt-get install --only-upgrade',
      argv: [
        APT_GET,
        '-q',
        '-y',
        ...lock,
        '-o',
        'Dpkg::Options::=--force-confdef',
        '-o',
        'Dpkg::Options::=--force-confold',
        'install',
        '--only-upgrade',
        '--no-remove',
        '--no-install-recommends',
        ...packages,
      ],
      timeoutMs: APT_INSTALL_TIMEOUT_MS,
    },
  ];
};

/**
 * The installed version of each package, from dpkg's database; a package
 * dpkg does not list as installed is left out. A `Multi-Arch: same` package
 * installed for more than one architecture (libatomic1) is listed once per
 * architecture, but dpkg keeps their versions the same, so one entry holds.
 *
 * @param {HelperDeps['run']} run - Runs a command
 * @param {string[]} packages - The packages
 * @returns {Promise<Map<string, string>>} Package to version
 */
export const installedVersions = async (run, packages) => {
  const result = await run(
    [
      DPKG_QUERY,
      '-W',
      '-f',
      '${Package}\\t${db:Status-Abbrev}\\t${Version}\\n',
      ...packages,
    ],
    { timeoutMs: 60_000 }
  );
  /** @type {Map<string, string>} */
  const versions = new Map();

  for (const line of result.output.split('\n')) {
    const [name = '', status = '', version = ''] = line.split('\t');

    if (packages.includes(name) && status.startsWith('ii') && version) {
      versions.set(name, version.trim());
    }
  }

  return versions;
};

/**
 * @typedef {object} HelperDeps
 * @property {(argv: string[], options: { timeoutMs: number })
 * => Promise<{ code: number, output: string }>} run - Runs a command, its
 * output going to the journal, and returns its exit code and output tail
 * @property {() => number} now - The clock
 * @property {(url: string, path: string, maxBytes: number) => Promise<void>}
 * download - Downloads a file
 * @property {number} owner - Who must own what root trusts: root
 * @property {string} top - Where ownership checks stop going up: `/`
 */

/**
 * @typedef {object} HelperResult
 * @property {number} version - `HELPER_PROTOCOL`
 * @property {string | null} id - The request's id, null when unreadable
 * @property {boolean} ok - Whether every command succeeded
 * @property {number} startedAt - When the run started
 * @property {number} finishedAt - When it ended
 * @property {{ name: string, from: string, to: string }[]} packages - What
 * was upgraded, or checked and left as it was
 * @property {string[]} skipped - Requested packages that are not installed
 * @property {string} [error] - Why it failed
 */

/**
 * Runs the apt commands for the installed packages of a request, stopping at
 * the first that fails.
 *
 * @param {{ id: string, packages: string[] }} request - The request
 * @param {HelperDeps} deps - The system
 * @returns {Promise<Omit<HelperResult, 'version' | 'startedAt' | 'finishedAt'>>}
 * The outcome
 */
export const upgrade = async (request, deps) => {
  const before = await installedVersions(deps.run, request.packages);
  const installed = request.packages.filter(name => before.has(name));
  const skipped = request.packages.filter(name => !before.has(name));
  const base = { id: request.id, skipped };

  if (installed.length === 0) {
    return { ...base, ok: true, packages: [] };
  }

  let error;

  for (const command of aptCommands(installed)) {
    const result = await deps.run(command.argv, {
      timeoutMs: command.timeoutMs,
    });

    if (result.code !== 0) {
      error = `${command.step} exited ${result.code}: ${result.output}`;
      break;
    }
  }

  const after = await installedVersions(deps.run, installed);
  const packages = installed.map(name => ({
    name,
    from: before.get(name) ?? '',
    to: after.get(name) ?? '',
  }));

  return error
    ? { ...base, ok: false, packages, error }
    : { ...base, ok: true, packages };
};

/**
 * @typedef {object} HelperConfig
 * @property {number} version - `HELPER_PROTOCOL`
 * @property {string} user - The daemon's user
 * @property {number} uid - Its id, which must own the request
 * @property {string} request - The request file the daemon writes
 * @property {string} result - The result file this helper writes, in a
 * folder only root may write
 * @property {string} node - The Node.js binary the install found, links
 * unresolved: the one a Node.js update replaces
 * @property {string} keyring - The Node.js release keys the install copied
 */

/**
 * Whether a value is a config of this version: the daemon's user and its
 * id, and absolute paths.
 *
 * @param {any} config - The parsed file
 * @returns {config is HelperConfig} True when it is
 */
const isConfig = config =>
  config?.version === HELPER_PROTOCOL &&
  typeof config.user === 'string' &&
  Number.isInteger(config.uid) &&
  config.uid > 0 &&
  [config.request, config.result, config.node, config.keyring].every(
    entry => typeof entry === 'string' && isAbsolute(entry)
  );

/**
 * Reads the config the install wrote, which must be owned by root (or the
 * owner given, for tests) and writable by no one else. The checks and the
 * read go through one handle opened without following a link, so the file
 * read is the file checked.
 *
 * @param {string} path - The config file
 * @param {number} [owner] - Who must own it
 * @returns {Promise<HelperConfig>} The config
 */
export const loadConfig = async (path, owner = 0) => {
  let handle;

  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ELOOP') {
      throw new HelperError(`${path} is a link`);
    }

    throw error;
  }

  await using opened = handle;
  const info = await opened.stat();

  if (!info.isFile() || info.uid !== owner || (info.mode & 0o022) !== 0) {
    throw new HelperError(
      `${path} must be owned by root and not writable by others`
    );
  }

  const text = await opened.readFile('utf8');
  const config = JSON.parse(text);

  if (!isConfig(config)) {
    throw new HelperError(`${path} is not a version ${HELPER_PROTOCOL} config`);
  }

  return config;
};

/**
 * Writes the result next to where it goes and renames it there, never
 * through a file that is already there.
 *
 * @param {string} path - The result file
 * @param {HelperResult} result - The result
 * @returns {Promise<void>}
 */
export const writeResult = async (path, result) => {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);

  await rm(tmp, { force: true });

  {
    await using handle = await open(tmp, 'wx', 0o644);

    await handle.writeFile(`${JSON.stringify(result, null, 2)}\n`);
    await handle.chmod(0o644);
  }

  await rename(tmp, path);
};

/**
 * Records refused requests too so the daemon learns why a run failed.
 *
 * @param {HelperConfig} config - The config
 * @param {HelperDeps} deps - The system
 * @returns {Promise<HelperResult>} The result
 */
export const runHelper = async (config, deps) => {
  const startedAt = deps.now();
  let outcome;

  try {
    const request = await readRequest(config);

    if ('vespiary' in request) {
      outcome = await replacePackage(request, config);
    } else if ('node' in request) {
      outcome = await updateNode(request, config, deps);
    } else {
      outcome = await upgrade(request, deps);
    }
  } catch (error) {
    if (!(error instanceof HelperError)) {
      throw error;
    }

    outcome = {
      id: null,
      ok: false,
      packages: [],
      skipped: [],
      error: error.message,
    };
  }

  return {
    version: HELPER_PROTOCOL,
    startedAt,
    finishedAt: deps.now(),
    ...outcome,
  };
};

/**
 * The unit's entry point: `system-update.mjs <config>`.
 *
 * @param {string[]} argv - `process.argv`
 * @returns {Promise<number>} The exit code
 */
export const main = async argv => {
  const path = argv[2];

  if (!path) {
    process.stderr.write('usage: system-update.mjs <config file>\n');

    return 2;
  }

  const config = await loadConfig(path);
  const result = await runHelper(config, {
    run: runLogged,
    now: Date.now,
    download: downloadFile,
    owner: 0,
    top: '/',
  });

  await writeResult(config.result, result);
  process.stdout.write(
    result.ok
      ? `upgraded ${result.packages.map(entry => `${entry.name} ${entry.from} -> ${entry.to}`).join(', ') || 'nothing'}\n`
      : `failed: ${result.error}\n`
  );

  return result.ok ? 0 : 1;
};

if (import.meta.main) {
  process.exitCode = await main(process.argv);
}
