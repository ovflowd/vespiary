import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { CLI_ENTRY } from '#core/shell.mjs';

export const hookFiles = { lstatSync };

/**
 * Check every component before following it, including intermediate links
 * and directories traversed before a "..". Symlink modes are ignored by Unix.
 * @param {string} path - Absolute path
 * @param {number} uid - Daemon uid
 * @returns {string} The resolved path after all components pass trust checks.
 */
const trusted = (path, uid) => {
  if (!isAbsolute(path)) {
    throw new Error(`Relative hook path: ${path}`);
  }
  const pending = path.split('/');
  let current = '/';
  let links = 0;
  while (pending.length) {
    current = join(current, pending.shift() ?? '');
    const info = hookFiles.lstatSync(current);
    if (
      (info.uid !== 0 && info.uid !== uid) ||
      (!info.isSymbolicLink() && info.mode & 0o022)
    ) {
      throw new Error(
        `Unsafe hook path ${current}: require root or daemon ownership and no group or other write access`
      );
    }
    if (info.isSymbolicLink()) {
      if (++links > 40) {
        throw new Error(`Too many hook links at ${current}`);
      }
      const target = readlinkSync(current);
      current = isAbsolute(target) ? '/' : dirname(current);
      pending.unshift(...target.split('/'));
    }
  }
  return current;
};

/**
 * Only follow the fixed system release switch when it names this package.
 * @param {string} system - Fixed system link
 * @param {string} loaded - Running interpreter or package entry
 * @returns {string} The verified spelling of the active CLI entry.
 */
const releasePath = (system, loaded) => {
  try {
    if (realpathSync(system) === loaded) {
      return system;
    }
  } catch {
    // Source exports and local installs need no system links.
  }
  return loaded;
};

/** @param {string} home - Daemon state directory
 * @returns {[string,string]} Stable absolute command prefix
 */
export const hookPaths = home => [
  join(home, 'bin/node'),
  join(home, 'bin/vespiary'),
];

/**
 * @param {string} path - State link
 * @param {string} target - Trusted installation
 * @param {number} uid - Daemon uid
 */
const checkLink = (path, target, uid) => {
  const resolved = trusted(path, uid);
  if (
    !lstatSync(path).isSymbolicLink() ||
    resolved !== trusted(target, uid) ||
    !lstatSync(resolved).isFile()
  ) {
    throw new Error(`Unexpected hook target at ${path}, expected ${target}`);
  }
};

/**
 * @param {string} path - State link
 * @param {string} target - Trusted installation
 * @param {number} uid - Daemon uid
 */
const installLink = (path, target, uid) => {
  trusted(target, uid);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) {
    if (!info.isSymbolicLink() || (info.uid !== uid && info.uid !== 0)) {
      throw new Error(`Unsafe hook link at ${path}`);
    }
    if (readlinkSync(path) === target) {
      return;
    }
    // A previous release may have been retired, but never silently repair
    // an existing link through an untrusted directory.
    try {
      trusted(path, uid);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  const temp = `${path}.${randomUUID()}`;
  symlinkSync(target, temp);
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
};

/**
 * Remember only the spelling of release switches. Recheck all components
 * even after the physical files this process loaded have disappeared.
 * @param {string} systemBin - Fixed system install prefix
 * @param {string} cli - Loaded package entry
 * @returns {(home: string, mode?: 'install' | 'inspect' | 'preflight', uid?:
 * number) => [string, string]}
 * A resolver that checks the current release and the daemon home on each call.
 */
export const createHookEntry = (systemBin, cli) => {
  /** @type {[string,string] | undefined} */
  let targets;
  /**
   * @param {string} home - Daemon state directory
   * @param {'install'|'inspect'|'preflight'} [mode] - Refresh links at launch only
   * @param {number} [uid] - Daemon uid for doctor
   * @returns {[string, string]}
   * The Node executable and CLI entry to use for the requested operation.
   */
  return (home, mode = 'install', uid = process.getuid?.()) => {
    if (uid === undefined) {
      throw new Error('Cannot determine daemon uid');
    }
    trusted(home, uid);
    const bin = join(home, 'bin');
    if (mode === 'install' && !lstatSync(bin, { throwIfNoEntry: false })) {
      mkdirSync(bin, { mode: 0o755 });
    }
    trusted(bin, uid);
    if (!lstatSync(bin).isDirectory()) {
      throw new Error(`Unsafe hook directory ${bin}`);
    }
    targets ??= [
      releasePath(join(systemBin, 'node'), process.execPath),
      releasePath(join(systemBin, 'vespiary'), cli),
    ];
    const paths = hookPaths(home);
    for (const i of /** @type {const} */ ([0, 1])) {
      if (
        mode === 'preflight' &&
        !lstatSync(paths[i], { throwIfNoEntry: false })
      ) {
        trusted(targets[i], uid);
        continue;
      }
      if (mode === 'install') {
        installLink(paths[i], targets[i], uid);
      }
      checkLink(paths[i], targets[i], uid);
    }
    return paths;
  };
};

export const hookEntry = createHookEntry('/usr/local/bin', CLI_ENTRY);
