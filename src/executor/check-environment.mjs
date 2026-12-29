import { access, constants, lstat, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    await access(path, constants.R_OK | constants.X_OK);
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
 * Choose a short, readable system path as the user running the wrapper.
 * Never descend through the daemon home or take a path from the job.
 * @returns {Promise<string>} Parent for private temporary directories
 */
export async function checkParent() {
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
    const root = await lstat('/');
    const dev = await lstat('/dev');
    if (dev.dev !== root.dev && dev.uid === process.getuid?.()) {
      await verifyParent(['/dev', '/dev/shm'], process.getuid?.());
      await access('/dev/shm', constants.W_OK | constants.X_OK);
      return '/dev/shm';
    }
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
  const parent = await checkParent();
  if (!spec.checks) {
    const temp = await privateTemp(parent, stack);
    Object.assign(run.env, tempEnv(temp));
  }
  if (
    spec.gate ||
    spec.checks?.length ||
    (spec.setup && !spec.setup.reviewInstall)
  ) {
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
