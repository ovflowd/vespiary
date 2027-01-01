// The adapter is outside code that sees the account's login, so it comes only
// by `vespiary install acp`: at the exact versions of the lockfile shipped
// here, without install scripts, in a folder per version. No update adds it,
// and another version than this release's is never run.

import {
  chmod,
  copyFile,
  mkdir,
  mkdtempDisposable,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { join } from 'node:path';

import { INSTALL_TIMEOUT_MS } from '#cli/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { readJson } from '#core/fs.mjs';
import { commandFailure, npmEnv, runCommand } from '#core/process.mjs';

import {
  ADAPTER_MANIFEST,
  ADAPTER_PACKAGE,
  ADAPTER_VERSION,
} from './constants.mjs';

/** What `npm ci` runs with: no bundled CLI and no install scripts. */
export const ADAPTER_INSTALL_ARGS = Object.freeze([
  'ci',
  '--omit=optional',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
]);

/** Others may read it, jobs included, and only its owner may write. */
const FOLDER_MODE = 0o755;

/** The bits that let anyone but the owner write. */
const OTHERS_WRITE = 0o022;

/**
 * @param {string} home - VESPIARY_HOME
 * @returns {string} The folder that holds every installed version
 */
export const adaptersRoot = home => join(home, 'acp');

/**
 * @param {string} home - VESPIARY_HOME
 * @returns {string} The folder of the version this release pins
 */
export const adapterFolder = home =>
  join(adaptersRoot(home), 'claude', ADAPTER_VERSION);

/**
 * @param {string} folder - An installation
 * @returns {string} The package inside it
 */
const packageFolder = folder => join(folder, 'node_modules', ADAPTER_PACKAGE);

/**
 * The entry point of the pinned adapter, if this node has it and nobody but
 * its owner can change it.
 *
 * @param {string} home - VESPIARY_HOME
 * @returns {Promise<string | null>} The path, or null
 */
export const installedAdapter = async home => {
  const folder = adapterFolder(home);
  const entry = join(packageFolder(folder), 'dist', 'index.js');

  try {
    for (const path of [adaptersRoot(home), folder, entry]) {
      const info = await stat(path);
      if (info.mode & OTHERS_WRITE && process.platform !== 'win32') {
        return null;
      }
    }
    const manifest = await readJson(
      join(packageFolder(folder), 'package.json'),
      null
    );

    return manifest?.version === ADAPTER_VERSION ? entry : null;
  } catch {
    return null;
  }
};

/**
 * Installs the pinned adapter. It appears in its folder only once it is whole.
 *
 * @param {string} home - VESPIARY_HOME
 * @param {{ env: NodeJS.ProcessEnv, run?: typeof runCommand }} options - The
 * environment npm runs in, and what runs it
 * @returns {Promise<string>} The adapter's entry point
 * @throws {VespiaryError} E_UNAVAILABLE, when npm fails
 */
export const installAdapter = async (home, { env, run = runCommand }) => {
  const parent = join(adaptersRoot(home), 'claude');
  // A job's umask would leave the files open to the agent user's group.
  const umask = process.umask(OTHERS_WRITE);

  try {
    // As `init` makes it: the folders below would leave a new home open.
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(parent, { recursive: true });
    await chmod(adaptersRoot(home), FOLDER_MODE);
    await chmod(parent, FOLDER_MODE);
    await using staging = await mkdtempDisposable(join(parent, '.new-'));
    for (const file of ['package.json', 'package-lock.json']) {
      await copyFile(join(ADAPTER_MANIFEST, file), join(staging.path, file));
    }
    const result = await run('npm', [...ADAPTER_INSTALL_ARGS], {
      cwd: staging.path,
      env: npmEnv(env),
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw unavailable(
        `could not install the adapter: ${commandFailure(result)}`
      );
    }
    await chmod(staging.path, FOLDER_MODE);
    const folder = adapterFolder(home);
    await rm(folder, { recursive: true, force: true });
    await rename(staging.path, folder);
  } finally {
    process.umask(umask);
  }

  const entry = await installedAdapter(home);
  if (!entry) {
    throw unavailable(
      `npm installed no usable ${ADAPTER_PACKAGE}@${ADAPTER_VERSION}`
    );
  }

  return entry;
};

/**
 * Removes every installed version. Saved sessions are the CLI's and stay.
 *
 * @param {string} home - VESPIARY_HOME
 * @returns {Promise<void>}
 */
export const removeAdapters = async home => {
  await rm(adaptersRoot(home), { recursive: true, force: true });
};
