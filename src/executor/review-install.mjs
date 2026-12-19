import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

import { z } from 'zod';

import { runCommand } from '#core/process.mjs';

import { PermanentJobError } from './errors.mjs';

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
  const canonical = await realpath(root);
  const below = relative(root, cwd);
  const actual = await realpath(cwd);
  const stat = await lstat(root);
  if (
    stat.isSymbolicLink() ||
    below.split(sep).includes('..') ||
    actual !== resolve(canonical, below)
  ) {
    throw new PermanentJobError('unsafe review install directory');
  }
  let current = root;
  for (const component of below.split(sep)) {
    current = join(current, component);
    const part = await lstat(current);
    if (part.isSymbolicLink()) {
      throw new PermanentJobError('unsafe review install directory');
    }
  }
  const pending = [cwd];
  for (const dir of pending) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink() || entry.name === '.npmrc') {
        throw new PermanentJobError(`unsafe review install input: ${path}`);
      }
      if (entry.isDirectory()) {
        pending.push(path);
      }
    }
  }
  const json = await readFile(join(cwd, 'package.json'), 'utf8');
  if (!manifest.safeParse(JSON.parse(json)).success) {
    throw new PermanentJobError('unsafe or unsupported npm workspace pattern');
  }
};

/**
 * Give npm an empty configuration and its own writable directories. Prefer
 * Landlock because Node permissions also forbid legitimate npm symlinks.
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
  }
  const permissions = `--permission --allow-fs-read=* "--allow-fs-write=${dir}" "--allow-fs-write=${tmp}"`;
  return { command: 'npm', args, env: { ...env, NODE_OPTIONS: permissions } };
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
