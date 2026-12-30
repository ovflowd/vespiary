import { mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { z } from 'zod';

import { pinChild } from '#cluster/files/directory.mjs';
import { TEXT_FILE_MAX_BYTES } from '#core/constants.mjs';
import { runCommand } from '#core/process.mjs';

import { pinFolder, readPinned } from './checkout-files.mjs';
import { COMMAND_PROBE_TIMEOUT_MS } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { probeReviewSandbox, sandboxedCommand } from './sandbox-probe.mjs';

/** Linux opens no longer path, and neither does npm. */
const MAX_PATH = 4096;

export const REVIEW_ARGS = [
  'ci',
  '--include=dev',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
];

const patterns = z.array(
  z
    .string()
    .regex(/^!?[\w@.*/-]+$/)
    .refine(
      pattern =>
        !pattern.replace(/^!/, '').startsWith('/') &&
        !pattern.split('/').includes('..') &&
        !pattern.startsWith('!..')
    )
);
const manifest = z.object({
  workspaces: z.union([patterns, z.object({ packages: patterns })]).optional(),
});

/**
 * npm cleans every workspace before installing. Reject links throughout the
 * input tree because workspace globs can select a linked ancestor too.
 *
 * @param {string} root - Worktree root
 * @param {string} cwd - npm directory
 */
export const checkInstallTree = async (root, cwd) => {
  await using stack = new AsyncDisposableStack();
  const dir = await pinFolder(stack, root, relative(root, cwd)).catch(cause => {
    throw new PermanentJobError('unsafe review install directory', { cause });
  });
  await checkFolder(dir, cwd);
  const json = await readPinned(
    join(dir, 'package.json'),
    TEXT_FILE_MAX_BYTES
  ).catch(cause => {
    const path = join(cwd, 'package.json');
    throw new PermanentJobError(`cannot read ${path}`, { cause });
  });
  if (!manifest.safeParse(JSON.parse(json.bytes.toString())).success) {
    throw new PermanentJobError('unsafe or unsupported npm workspace pattern');
  }
};

/**
 * Looks for links and npm settings in a folder and everything below it. Each
 * folder stays open while those in it are checked, so the depth has a limit.
 *
 * @param {string} dir - The pinned folder
 * @param {string} shown - Its path, for messages
 */
const checkFolder = async (dir, shown) => {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(shown, entry.name);
    if (
      entry.isSymbolicLink() ||
      entry.name === '.npmrc' ||
      path.length >= MAX_PATH
    ) {
      throw new PermanentJobError(`unsafe review install input: ${path}`);
    }
    if (entry.isDirectory()) {
      await using stack = new AsyncDisposableStack();
      const child = await pinChild(stack, join(dir, entry.name));
      await checkFolder(child, path);
    }
  }
};

/**
 * Give npm an empty configuration and its own writable directories. Prefer OS
 * sandboxing because Node permissions also forbid legitimate npm symlinks.
 *
 * @param {string} cwd - Checked project directory
 * @param {string} scratch - Job scratch
 * @param {string} path - Executable search path
 * @param {boolean} [namespaced] - Parent review under bubblewrap
 * @returns {Promise<{env: Record<string,string>, command: string, args: string[]}>} Restricted invocation
 */
export const reviewInvocation = async (
  cwd,
  scratch,
  path,
  namespaced = false
) => {
  const home = await mkdtemp(join(scratch, 'npm-'));
  const config = join(home, 'npmrc');
  await writeFile(config, '', { flag: 'wx', mode: 0o600 });
  const dir = await realpath(cwd);
  const tmp = await realpath(home);
  if (/[*"\\\n]/.test(dir + tmp)) {
    throw new PermanentJobError('unsupported npm permission path');
  }
  const env = {
    PATH: path,
    HOME: home,
    TMPDIR: home,
    npm_config_userconfig: config,
    npm_config_cache: join(home, 'cache'),
    npm_config_prefix: cwd,
  };
  const args = [...REVIEW_ARGS, '--prefix', dir];
  if (namespaced) {
    return { env, command: 'npm', args };
  }
  if (process.platform === 'linux') {
    const help = await runCommand('setpriv', ['--help'], { env });
    if (help.stdout.includes('--landlock-rule')) {
      return {
        env,
        command: 'setpriv',
        args: landlockArgs([dir, tmp], ['npm', ...args]),
      };
    }
    const probe = await probeReviewSandbox(env);
    if (probe.code === 0) {
      const boxed = await sandboxedCommand(
        [dir, tmp],
        { command: 'npm', args },
        env
      );
      return { ...boxed, env };
    }
    const direct = await directLandlock(dir, tmp, env);
    if (direct) {
      return {
        env,
        command: direct.command,
        args: [...direct.args, 'npm', ...args],
      };
    }
  }
  const permissions = `--permission --allow-fs-read=* "--allow-fs-write=${dir}" "--allow-fs-write=${tmp}"`;
  return { command: 'npm', args, env: { ...env, NODE_OPTIONS: permissions } };
};

/**
 * Older util-linux can lack the CLI even on a Landlock-capable kernel.
 * Probe the complete ruleset in isolated Python before selecting this path.
 *
 * @param {string} dir - Project directory
 * @param {string} tmp - Private npm home
 * @param {Record<string, string>} env - Install environment
 * @returns {Promise<{command: string, args: string[]} | null>} Available launcher
 */
const directLandlock = async (dir, tmp, env) => {
  if (process.arch !== 'x64' && process.arch !== 'arm64') {
    return null;
  }
  const command = '/usr/bin/python3';
  const args = [
    '-I',
    '-S',
    '-B',
    join(import.meta.dirname, 'review-landlock.py'),
    dir,
    tmp,
  ];
  const probe = await runCommand(command, args, {
    env,
    timeoutMs: COMMAND_PROBE_TIMEOUT_MS,
  });
  return probe.code === 0 ? { command, args } : null;
};

/**
 * Landlock applies to the whole process tree, including npm scripts and
 * their descendants. Fail closed if setpriv cannot install the rules.
 *
 * @param {string[]} roots - Allowed directories
 * @param {string[]} argv - Program and arguments
 * @returns {string[]} Arguments for setpriv
 */
const landlockArgs = (roots, argv) => {
  const rights =
    'write-file,remove-dir,remove-file,make-char,make-dir,make-reg,make-sock,make-fifo,make-block,make-sym,refer,truncate';
  return [
    '--no-new-privs',
    '--landlock-access',
    `fs:${rights}`,
    '--landlock-rule',
    'path-beneath:write-file,truncate:/dev/null',
    ...roots.flatMap(root => [
      '--landlock-rule',
      `path-beneath:${rights}:${root}`,
    ]),
    '--',
    ...argv,
  ];
};
