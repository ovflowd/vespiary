import {
  access,
  constants,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { LAUNCH_FILE } from './constants.mjs';
import { gitConfigEnv, gitEnv, workspaceConfig } from './git.mjs';
import { removeTree } from './remove-tree.mjs';

/** @import { WrapperRun } from './types.d.ts' */

/**
 * @param {string[]} paths - Every directory from the trust boundary down
 * @param {number|undefined} owner - Trusted owner
 */
const verifyParent = async (paths, owner) => {
  for (const path of paths) {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      (info.uid !== 0 && info.uid !== owner) ||
      ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
    ) {
      throw new Error(`Untrusted parent of check directory: ${path}`);
    }
  }
};

/**
 * Prefer the short system path. In a restricted wrapper the executor already
 * provides a writable job directory under its trusted installation home.
 * Check the whole descent against the owner of the daemon's launch file.
 * Never take a path from the job environment or its scratch contents.
 * @param {string} dir - Executor job directory
 * @returns {Promise<string>} Parent for the checks
 */
export async function checkParent(dir) {
  if (process.platform === 'win32') {
    return tmpdir();
  }
  const mac = process.platform === 'darwin';
  const parent = mac ? '/private/tmp' : '/tmp';
  try {
    await verifyParent(
      mac ? ['/', '/private', parent] : ['/', parent],
      process.getuid?.()
    );
    await access(parent, constants.W_OK | constants.X_OK);
    return parent;
  } catch {
    const jobs = dirname(dir);
    const home = dirname(jobs);
    const launch = await lstat(join(dir, LAUNCH_FILE));
    const canonical = await realpath(dir);
    if (!launch.isFile() || canonical !== dir) {
      throw new Error(`Untrusted parent of check directory: ${dir}`);
    }
    await verifyParent([home, jobs, dir], launch.uid);
    return dir;
  }
}

/**
 * Only temporary files, runtime sockets and a fallback home belong here.
 * Setup and checks keep the launch's allowed home and persistent XDG paths.
 * @param {string} parent - Trusted temporary parent
 * @param {AsyncDisposableStack} stack - Lifetime of the wrapper's children
 * @returns {Promise<Record<string,string>>} Directory variables
 */
export async function checkFolders(parent, stack) {
  const path = await mkdtemp(join(parent, 'vsp-'));
  // An immutable cache or a busy mount must never replace a child's result.
  stack.defer(async () => {
    await removeTree(path).catch(() => {});
  });
  const folders = {
    HOME: join(path, 'home'),
    TMPDIR: join(path, 'tmp'),
    XDG_RUNTIME_DIR: join(path, 'run'),
  };
  for (const dir of Object.values(folders)) {
    await mkdir(dir, { mode: 0o700 });
  }
  return {
    ...folders,
    TMP: folders.TMPDIR,
    TEMP: folders.TMPDIR,
    TMUX_TMPDIR: folders.TMPDIR,
  };
}

/**
 * @param {Pick<WrapperRun,'env'|'checkDirs'>} run - Launch with a private check tree
 * @param {string[]} allowed - Variable names for this step
 * @param {string} [root] - Workspace trusted by the launch
 * @returns {Record<string,string>} Only the launch allowlist and check settings
 */
export function checkEnvironment({ env, checkDirs }, allowed, root) {
  if (!checkDirs) {
    throw new Error('Missing check directories');
  }
  const inherited = Object.fromEntries(
    Object.entries(env).filter(([key]) => allowed.includes(key))
  );
  return {
    ...gitEnv(inherited),
    ...checkDirs,
    HOME: inherited.HOME || checkDirs.HOME,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(checkDirs.HOME, '.gitconfig'),
    // Git reads these XDG files even with an explicit global config.
    ...gitConfigEnv([
      ...workspaceConfig(root),
      ['core.excludesFile', '/dev/null'],
      ['core.attributesFile', '/dev/null'],
    ]),
  };
}

/**
 * Reviews have their own sandbox and temporary home.
 * @param {WrapperRun['spec']} spec - The launch
 * @returns {number | boolean | { commands: string[][]; root: string; resumeArgs: string[]; env: string[]; } | null}
 * A truthy result when check or setup execution needs dedicated directories.
 */
const needsCheckFolders = spec =>
  spec.gate ||
  spec.checks?.length ||
  (spec.setup && !spec.review && !spec.setup.reviewInstall);

/**
 * @param {WrapperRun} run - The launch, which gets the folders
 * @param {AsyncDisposableStack} stack - Removes them with the run
 */
export const addCheckFolders = async (run, stack) => {
  if (needsCheckFolders(run.spec)) {
    const parent = await checkParent(run.files.dir);
    run.checkDirs = await checkFolders(parent, stack);
  }
};
