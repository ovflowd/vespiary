import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { z } from 'zod';

import { isNotFound, pathExists, writeFileAtomic } from '#core/fs.mjs';

import { PRIVATE_FILE_MODE } from '../constants.mjs';
import {
  CLAUDE_GLOBAL_CONFIG,
  CLAUDE_LEGACY_GLOBAL_CONFIG,
} from './constants.mjs';

/** @import { InteractiveSeed } from '../types.d.ts' */

/**
 * The part of Claude Code's global config the seed reads and writes; every
 * other key is kept as it is. A file that does not fit is left alone.
 */
const globalConfigSchema = z.looseObject({
  projects: z.record(z.string(), z.looseObject({})).optional(),
});

/**
 * Whether a path lies inside a directory (or is it).
 *
 * @param {string} path - The path
 * @param {string} dir - The directory
 * @returns {boolean} True when inside
 */
const isInside = (path, dir) => {
  const rel = relative(resolve(dir), resolve(path));

  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/**
 * The global config file a session with this environment reads:
 * `.claude.json` in CLAUDE_CONFIG_DIR, else in HOME. A legacy `.config.json`
 * in the config directory wins when it exists, as Claude Code itself reads
 * that one first (https://code.claude.com/docs/en/errors#two-claude-code-config-files-exist).
 *
 * @param {Record<string, string>} env - The session's environment
 * @returns {Promise<{ path: string, configDir: string | null } | null>} The
 * file and the CLAUDE_CONFIG_DIR, or null without either variable
 */
export const claudeGlobalConfig = async env => {
  const configDir = env.CLAUDE_CONFIG_DIR || null;
  const home = env.HOME || null;
  const dir = configDir ?? (home ? join(home, '.claude') : null);
  if (!dir) {
    return null;
  }

  const legacy = join(dir, CLAUDE_LEGACY_GLOBAL_CONFIG);
  const hasLegacy = await pathExists(legacy);
  if (hasLegacy) {
    return { path: legacy, configDir };
  }

  return {
    path: join(configDir ?? /** @type {string} */ (home), CLAUDE_GLOBAL_CONFIG),
    configDir,
  };
};

/**
 * The global config's current contents: `{}` when it is missing, null when it
 * is not JSON that fits the schema or is a symlink (a dotfile manager's),
 * which is then left alone.
 *
 * @param {string} path - The file
 * @returns {Promise<Record<string, any> | null>} Its contents, or null
 */
const readConfig = async path => {
  let handle;
  try {
    // One open that refuses a symlink, not lstat then read: the file could be
    // swapped for one in between. O_NONBLOCK keeps a FIFO from blocking the
    // open before the isFile check below turns it away.
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error) {
    if (isNotFound(error)) {
      return {};
    }

    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ELOOP') {
      return null;
    }

    throw error;
  }

  await using file = handle;
  const info = await file.stat();
  if (!info.isFile()) {
    return null;
  }

  const text = await file.readFile('utf8');

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }

  // The parsed value, not zod's copy, is kept: zod reorders the keys, and the
  // file should change only where the seed writes.
  return globalConfigSchema.safeParse(value).success ? value : null;
};

/**
 * The orchestrator's directory as given and as Claude Code keys it: its
 * physical path (getcwd resolves symlinks), when that differs.
 *
 * @param {string} cwd - The directory
 * @returns {Promise<string[]>} One or two paths
 */
const projectKeys = async cwd => {
  try {
    const physical = await realpath(cwd);

    return physical === cwd ? [cwd] : [cwd, physical];
  } catch (error) {
    if (isNotFound(error)) {
      return [cwd];
    }

    throw error;
  }
};

/**
 * Records, before the orchestrator's TUI starts, the first-run answers it
 * would otherwise stop on: trust for the orchestrator's own directory, and,
 * only in a config directory Vespiary owns (an account home under
 * VESPIARY_HOME), that onboarding (theme picker, security notes) is done.
 *
 * Trust is the documented `projects["<path>"].hasTrustDialogAccepted` key
 * (https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder),
 * for this one directory, under its physical path too when a symlink leads
 * to it, as Claude Code keys projects by getcwd(): a parent or repository
 * root is never trusted, so an orchestrator directory inside a git checkout
 * may still ask.
 * `hasCompletedOnboarding` is NOT a documented setting: Claude Code's docs
 * only name it in an error message. It is set where nobody else's
 * configuration can be affected, and the guard still reports needs_setup
 * should a release ignore it.
 *
 * @param {InteractiveSeed} seed - The directory, environment and VESPIARY_HOME
 * @returns {Promise<void>}
 */
export const seedClaudeInteractive = async ({ cwd, env, vespiaryHome }) => {
  const target = await claudeGlobalConfig(env);
  if (!target) {
    return;
  }

  const config = await readConfig(target.path);
  if (!config) {
    return;
  }

  const owned =
    target.configDir !== null && isInside(target.configDir, vespiaryHome);
  const keys = await projectKeys(cwd);
  const projects = { ...config.projects };
  const untrusted = keys.filter(
    key => projects[key]?.hasTrustDialogAccepted !== true
  );
  const onboarded = !owned || config.hasCompletedOnboarding === true;
  if (untrusted.length === 0 && onboarded) {
    return;
  }

  for (const key of untrusted) {
    projects[key] = { ...projects[key], hasTrustDialogAccepted: true };
  }

  const next = {
    ...config,
    ...(owned && { hasCompletedOnboarding: true }),
    projects,
  };
  // A Claude Code running on the same config can rewrite it between the read
  // and this write, and its change is then lost. Accepted: the write happens
  // only while the answers are missing (a first start), the replacement is
  // atomic (never a torn file), and Claude Code itself rewrites the file
  // without a lock.
  await writeFileAtomic(target.path, `${JSON.stringify(next, null, 2)}\n`, {
    mode: PRIVATE_FILE_MODE,
  });
};
