// The root helper of `vespiary install system-updates`. The install copies
// this file, as it is, to a root-owned path and runs it from a oneshot unit,
// so it imports nothing but Node.js itself: a package the daemon's user can
// write must never run as root. It takes no input but the request file the
// daemon writes, and upgrades only packages that are both installed and on
// the allowlist below.

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

/** The version of the request, result and config files. */
export const HELPER_PROTOCOL = 1;

/**
 * Vespiary's own system dependencies on Debian and Ubuntu: the tools doctor
 * and the bare-metal guide ask for (git, tmux, bubblewrap, the OpenSSH
 * client), the libraries and certificates Node.js and git need, rootless
 * Docker's and the runner units' helpers (uidmap, polkitd), and the git
 * hosts' CLIs. Node.js, Docker and Ollama are left out on purpose: replacing
 * them restarts or breaks what runs on them.
 */
export const ALLOWED_PACKAGES = Object.freeze([
  'bubblewrap',
  'ca-certificates',
  'gh',
  'git',
  'glab',
  'libatomic1',
  'openssh-client',
  'polkitd',
  'tmux',
  'uidmap',
]);

/** The largest request file read, in bytes. */
export const MAX_REQUEST_BYTES = 4096;

/** The most output kept in the result; all of it goes to the journal. */
const OUTPUT_TAIL_CHARS = 2000;

/** How long `apt-get update` and the upgrade may take. */
export const APT_UPDATE_TIMEOUT_MS = 10 * 60_000;
export const APT_INSTALL_TIMEOUT_MS = 20 * 60_000;

/** How long apt waits for another apt or unattended-upgrades to finish. */
const LOCK_WAIT_SECONDS = 300;

const APT_GET = '/usr/bin/apt-get';
const DPKG_QUERY = '/usr/bin/dpkg-query';

const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,63}$/;
const REQUEST_ID = /^[\w-]{1,100}$/;

/** A request the helper refuses, with why. */
export class HelperError extends Error {}

/**
 * Checks the request file's metadata: a regular file, not a link, owned by
 * the daemon's user, writable by no one else, and small.
 *
 * @param {import('node:fs').Stats} info - The open file's stat
 * @param {number} uid - The daemon's user id
 * @returns {void}
 */
export const checkRequestStat = (info, uid) => {
  if (!info.isFile()) {
    throw new HelperError('the request is not a regular file');
  }

  if (info.uid !== uid) {
    throw new HelperError(
      `the request is owned by uid ${info.uid}, not ${uid}`
    );
  }

  if ((info.mode & 0o022) !== 0) {
    throw new HelperError('the request is writable by group or others');
  }

  if (info.nlink !== 1) {
    throw new HelperError('the request has other hard links');
  }

  if (info.size > MAX_REQUEST_BYTES) {
    throw new HelperError('the request is too large');
  }
};

/**
 * Parses a request: exactly `version`, `id` and `packages`, every package a
 * Debian package name on the allowlist, none twice.
 *
 * @param {string} text - The file's contents
 * @returns {{ id: string, packages: string[] }} The request
 */
export const parseRequest = text => {
  let value;

  try {
    value = JSON.parse(text);
  } catch {
    throw new HelperError('the request is not JSON');
  }

  const keys = value && typeof value === 'object' ? Object.keys(value) : [];
  const expected = ['id', 'packages', 'version'];

  if (Array.isArray(value) || keys.toSorted().join() !== expected.join()) {
    throw new HelperError(
      `the request must have exactly ${expected.join(', ')}`
    );
  }

  if (value.version !== HELPER_PROTOCOL) {
    throw new HelperError(`the request is not version ${HELPER_PROTOCOL}`);
  }

  if (typeof value.id !== 'string' || !REQUEST_ID.test(value.id)) {
    throw new HelperError('the request id is malformed');
  }

  return { id: value.id, packages: checkPackages(value.packages) };
};

/**
 * Checks the requested packages against the allowlist.
 *
 * @param {unknown} packages - What the request names
 * @returns {string[]} The packages
 */
export const checkPackages = packages => {
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new HelperError('the request names no packages');
  }

  if (packages.length > ALLOWED_PACKAGES.length) {
    throw new HelperError('the request names too many packages');
  }

  for (const name of packages) {
    if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
      throw new HelperError('the request names a malformed package');
    }

    if (!ALLOWED_PACKAGES.includes(name)) {
      throw new HelperError(`${name} is not a package Vespiary may upgrade`);
    }
  }

  if (new Set(packages).size !== packages.length) {
    throw new HelperError('the request names a package twice');
  }

  return packages;
};

/**
 * Opens the request for reading without following a link; a link swapped in
 * since the path was checked, or a request gone, is refused like any other.
 *
 * @param {string} path - The request file
 * @returns {Promise<import('node:fs/promises').FileHandle>} The open file
 */
const openRequest = async path => {
  try {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );

    return handle;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;

    if (code === 'ELOOP') {
      throw new HelperError('the request is a link');
    }

    if (code === 'ENOENT') {
      throw new HelperError('there is no request');
    }

    throw error;
  }
};

/**
 * Reads the request without following a link anywhere in its path, and
 * checks the open file before reading a byte of it.
 *
 * @param {{ request: string, uid: number }} config - Where the request is and
 * whose it must be
 * @returns {Promise<{ id: string, packages: string[] }>} The request
 */
export const readRequest = async config => {
  let real;

  try {
    real = await realpath(config.request);
  } catch {
    throw new HelperError('there is no request');
  }

  if (real !== config.request) {
    throw new HelperError('the request path goes through a link');
  }

  await using handle = await openRequest(config.request);
  const info = await handle.stat();

  checkRequestStat(info, config.uid);

  // Never more than the limit, even when the file grew since the stat.
  const buffer = Buffer.alloc(MAX_REQUEST_BYTES + 1);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);

  if (bytesRead > MAX_REQUEST_BYTES) {
    throw new HelperError('the request is too large');
  }

  return parseRequest(buffer.toString('utf8', 0, bytesRead));
};

/**
 * The environment of every apt command: a fixed PATH, no prompts, English
 * output, and needrestart only listing what to restart, so it never restarts
 * the daemon that is waiting on this run.
 *
 * @returns {NodeJS.ProcessEnv} The environment
 */
export const aptEnv = () => ({
  PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
  DEBIAN_FRONTEND: 'noninteractive',
  APT_LISTCHANGES_FRONTEND: 'none',
  NEEDRESTART_MODE: 'l',
  LC_ALL: 'C',
});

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
 * Runs a command with the apt environment, passing its output on to the
 * journal and keeping its tail; past its time limit it is stopped.
 *
 * @param {string[]} argv - The command
 * @param {{ timeoutMs: number }} options - Its time limit
 * @returns {Promise<{ code: number, output: string }>} Its exit code (1 when
 * a signal or the limit stopped it, 127 when it could not start) and output
 * tail
 */
export const runLogged = (argv, options) => {
  const [command = '', ...args] = argv;
  /** @type {PromiseWithResolvers<{ code: number, output: string }>} */
  const { promise, resolve } = Promise.withResolvers();
  const child = spawn(command, args, {
    env: aptEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tail = '';
  /**
   * Keeps the end of the output and passes it on.
   *
   * @param {NodeJS.WriteStream} stream - Where it goes
   * @returns {(chunk: Buffer) => void} The listener
   */
  const keep = stream => chunk => {
    stream.write(chunk);
    tail = `${tail}${chunk.toString('utf8')}`.slice(-OUTPUT_TAIL_CHARS);
  };
  const timer = setTimeout(() => {
    tail = `${tail}\n(stopped after ${options.timeoutMs / 60_000} minutes)`;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  }, options.timeoutMs);

  child.stdout.on('data', keep(process.stdout));
  child.stderr.on('data', keep(process.stderr));
  child.on('error', error => {
    clearTimeout(timer);
    resolve({ code: 127, output: error.message });
  });
  child.on('close', code => {
    clearTimeout(timer);
    resolve({ code: code ?? 1, output: tail.trim() });
  });

  return promise;
};

/**
 * @typedef {object} HelperConfig
 * @property {number} version - `HELPER_PROTOCOL`
 * @property {string} user - The daemon's user
 * @property {number} uid - Its id, which must own the request
 * @property {string} request - The request file the daemon writes
 * @property {string} result - The result file this helper writes, in a
 * folder only root may write
 */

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
  const paths = [config?.request, config?.result];

  if (
    config?.version !== HELPER_PROTOCOL ||
    typeof config.user !== 'string' ||
    !Number.isInteger(config.uid) ||
    config.uid <= 0 ||
    !paths.every(entry => typeof entry === 'string' && isAbsolute(entry))
  ) {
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
 * One run: reads the request and upgrades what it may. A request it
 * refuses becomes a failed result, so the daemon learns why.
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

    outcome = await upgrade(request, deps);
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
  const result = await runHelper(config, { run: runLogged, now: Date.now });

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
