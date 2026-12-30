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
 * @param {number} mode - Required access to each directory
 */
const verifyParent = async (
  paths,
  owner,
  mode = constants.R_OK | constants.X_OK
) => {
  for (const path of paths) {
    const info = await lstat(path);
    await access(path, mode);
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
 * Validate the descent from the daemon home against the launch file's owner.
 * @param {string} dir - Executor job directory
 * @returns {Promise<string>} Canonical, writable job directory
 */
async function jobTempParent(dir) {
  const jobs = dirname(dir);
  const launch = await lstat(join(dir, LAUNCH_FILE));
  const canonical = await realpath(dir);
  if (!launch.isFile() || canonical !== dir) {
    throw new Error(`Untrusted parent of check directory: ${dir}`);
  }
  // The isolated worker may traverse the daemon home without listing it.
  await verifyParent([dirname(jobs), jobs, dir], launch.uid, constants.X_OK);
  await access(dir, constants.W_OK | constants.X_OK);
  return dir;
}

/**
 * Prefer a short, readable system path as the wrapper user. If system
 * locations are unavailable, validate the executor's own job directory.
 * @param {string} dir - Executor job directory
 * @returns {Promise<string>} Parent for private temporary directories
 */
async function checkParent(dir) {
  if (process.platform === 'win32') {
    return tmpdir();
  }
  const parents =
    process.platform === 'darwin'
      ? [
          ['/', '/private', '/private/tmp'],
          ['/', '/private', '/private/var', '/private/var/tmp'],
        ]
      : [
          ['/', '/tmp'],
          ['/', '/var', '/var/tmp'],
        ];
  const failures = [];
  for (const paths of parents) {
    const parent = paths.at(-1);
    if (!parent) {
      continue;
    }
    try {
      await verifyParent(paths, process.getuid?.());
      await access(parent, constants.W_OK | constants.X_OK);
      return parent;
    } catch (error) {
      failures.push(String(error));
    }
  }
  // In a nested sandbox host owners can be unmapped. Bubblewrap mounts
  // a separate /dev owned by the sandbox user. Only use that private mount.
  if (process.platform === 'linux') {
    try {
      const root = await lstat('/');
      const dev = await lstat('/dev');
      if (dev.dev !== root.dev && dev.uid === process.getuid?.()) {
        await verifyParent(['/dev', '/dev/shm'], process.getuid?.());
        await access('/dev/shm', constants.W_OK | constants.X_OK);
        return '/dev/shm';
      }
    } catch (error) {
      failures.push(String(error));
    }
  }
  try {
    const parent = await jobTempParent(dir);
    return parent;
  } catch (error) {
    failures.push(String(error));
  }
  throw new Error(
    `No trusted writable temporary directory: ${failures.join(', ')}`
  );
}

/**
 * @param {string} parent - Verified temporary parent
 * @param {AsyncDisposableStack} stack - Lifetime of the wrapper's children
 * @returns {Promise<string>} A fresh private directory
 */
async function privateTemp(parent, stack) {
  const path = await mkdtemp(join(parent, 'v-'));
  // An immutable cache or a busy mount must never replace a child's result.
  stack.defer(async () => {
    await removeTree(path).catch(() => {});
  });
  return path;
}

/**
 * @param {string} path - Private temporary directory
 * @returns {Record<string,string>} Temporary paths for tools and sockets
 */
export const tempEnv = path => ({
  TMPDIR: path,
  TMP: path,
  TEMP: path,
  TMUX_TMPDIR: path,
});

/**
 * Only temporary files, runtime sockets and a fallback home belong here.
 * Setup and checks keep the launch's allowed home and persistent XDG paths.
 * @param {string} parent - Trusted temporary parent
 * @param {AsyncDisposableStack} stack - Lifetime of the wrapper's children
 * @returns {Promise<Record<string,string>>} Directory variables
 */
export async function checkFolders(parent, stack) {
  const path = await privateTemp(parent, stack);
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
    ...tempEnv(folders.TMPDIR),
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
 * Allocate as the wrapper user, inside its own mount namespace. Setup and
 * checks share a tree separate from the provider. Reviews get private mounts.
 * @param {WrapperRun} run - Current launch
 * @param {AsyncDisposableStack} stack - Lifetime of the wrapper's children
 */
export async function addTemporaryFolders(run, stack) {
  const { spec } = run;
  if (spec.review) {
    return;
  }
  const agent = !spec.checks;
  const checks =
    (agent && spec.gate) ||
    (!spec.queueIntegration && spec.checks?.length) ||
    (spec.setup && !spec.setup.reviewInstall);
  if (!agent && !checks) {
    return;
  }
  const parent = await checkParent(run.files.dir);
  if (agent) {
    const temp = await privateTemp(parent, stack);
    Object.assign(run.env, tempEnv(temp));
  }
  if (checks) {
    run.checkDirs = await checkFolders(parent, stack);
  }
}

/**
 * Give providers that request scratch access the same access to the temporary
 * directory. Its name is only known here, including when resuming after a gate.
 * @param {WrapperRun} run - Current launch
 * @returns {string[]} Provider arguments
 */
export function agentArgs({ spec, files, env }) {
  const temp = spec.review ? '/dev/vsp' : env.TMPDIR;
  return spec.args.flatMap((arg, index) => {
    if (arg === files.scratch && spec.args[index - 1] === '--add-dir') {
      return [arg, '--add-dir', temp];
    }
    return arg === `--add-dir=${files.scratch}`
      ? [arg, `--add-dir=${temp}`]
      : [arg];
  });
}
