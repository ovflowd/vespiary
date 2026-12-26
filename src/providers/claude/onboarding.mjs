import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

import { z } from 'zod';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { isNotFound, pathExists } from '#core/file-entry.mjs';

import { PRIVATE_FILE_MODE } from '../constants.mjs';
import {
  CLAUDE_GLOBAL_CONFIG,
  CLAUDE_LEGACY_GLOBAL_CONFIG,
  CLAUDE_SEED_SETTINGS,
  CLAUDE_USER_SETTINGS,
} from './constants.mjs';

/** @import { InteractiveSeed } from '../types.d.ts' */

/**
 * The part of Claude Code's global config the seed reads and writes; every
 * other key is kept as it is. A file that does not fit is left alone.
 */
const globalConfigSchema = z.looseObject({
  projects: z.record(z.string(), z.looseObject({})).optional(),
});

/** A user settings file: any JSON object, every key kept as it is. */
const settingsSchema = z.looseObject({});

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
 * A path with every directory that exists resolved to its physical location,
 * so a symlink inside VESPIARY_HOME that leads out of it is seen.
 *
 * @param {string} path - The path
 * @returns {Promise<string>} Its physical form
 */
const physicalPath = async path => {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    const parent = dirname(absolute);
    if (!isNotFound(error) || parent === absolute) {
      throw error;
    }

    const physicalParent = await physicalPath(parent);

    return join(physicalParent, basename(absolute));
  }
};

/**
 * Whether Vespiary owns a config file: it lies inside VESPIARY_HOME, as
 * written and physically.
 *
 * @param {string} path - The file
 * @param {string} vespiaryHome - VESPIARY_HOME
 * @returns {Promise<boolean>} True when it may be seeded
 */
const ownedFile = async (path, vespiaryHome) => {
  if (!isInside(path, vespiaryHome)) {
    return false;
  }

  const [file, home] = await Promise.all([
    physicalPath(path),
    physicalPath(vespiaryHome),
  ]);

  return isInside(file, home);
};

/**
 * The global config file a session with this environment reads:
 * `.claude.json` in CLAUDE_CONFIG_DIR, else in HOME. A legacy `.config.json`
 * in the config directory wins when it exists, as Claude Code itself reads
 * that one first (https://code.claude.com/docs/en/errors#two-claude-code-config-files-exist).
 *
 * @param {Record<string, string>} env - The session's environment
 * @returns {Promise<string | null>} The file, or null without either
 * variable
 */
const claudeGlobalConfig = async env => {
  const configDir = env.CLAUDE_CONFIG_DIR || null;
  const home = env.HOME || null;
  const dir = configDir ?? (home ? join(home, '.claude') : null);
  if (!dir) {
    return null;
  }

  const legacy = join(dir, CLAUDE_LEGACY_GLOBAL_CONFIG);
  const hasLegacy = await pathExists(legacy);
  if (hasLegacy) {
    return legacy;
  }

  return join(configDir ?? /** @type {string} */ (home), CLAUDE_GLOBAL_CONFIG);
};

/**
 * A config file's current contents: `{}` when it is missing, null when it is
 * not JSON that fits the schema or is a symlink (a dotfile manager's), which
 * is then left alone.
 *
 * @param {string} path - The file
 * @param {z.ZodType} [schema] - What it must hold, the global config's by
 * default
 * @returns {Promise<Record<string, any> | null>} Its contents, or null
 */
const readConfig = async (path, schema = globalConfigSchema) => {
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
  return schema.safeParse(value).success ? value : null;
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
 * Writes the documented settings that keep Claude Code's startup dialogs
 * away into the user settings file of a config directory Vespiary owns
 * (`settings.json` in CLAUDE_CONFIG_DIR, else in HOME/.claude): `theme`
 * (https://code.claude.com/docs/en/settings-reference#theme), which first-run
 * setup otherwise asks for in its theme picker, and `tui`
 * (https://code.claude.com/docs/en/settings-reference#tui): with it saved,
 * Claude Code starts in that renderer and does not offer the fullscreen one
 * in a dialog. Only a key the file does not set yet is written, so a choice
 * someone made there is kept.
 *
 * @param {Record<string, string>} env - The session's environment
 * @param {string} vespiaryHome - VESPIARY_HOME
 * @returns {Promise<void>}
 */
const seedSettings = async (env, vespiaryHome) => {
  const configDir =
    env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, '.claude') : null);
  if (!configDir) {
    return;
  }

  const target = join(configDir, CLAUDE_USER_SETTINGS);
  const owned = await ownedFile(target, vespiaryHome);
  if (!owned) {
    return;
  }

  const settings = await readConfig(target, settingsSchema);
  if (!settings) {
    return;
  }

  const missing = Object.entries(CLAUDE_SEED_SETTINGS).filter(
    ([key]) => !(key in settings)
  );
  if (missing.length === 0) {
    return;
  }

  const next = { ...settings, ...Object.fromEntries(missing) };
  await writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`, {
    mode: PRIVATE_FILE_MODE,
  });
};

/**
 * Records, before the orchestrator's TUI starts, the first-run answers it
 * would otherwise stop on: trust for the orchestrator's own directory, and,
 * only in a config file Vespiary owns (under VESPIARY_HOME), that onboarding
 * (theme picker, security notes) is done. That is an account home for a CLI
 * login, and also HOME where it is VESPIARY_HOME, as the packaged service
 * runs: a session with no account yet, or with an API key or OAuth token,
 * reads its config there, and a session started before anyone signed in
 * otherwise sat on the theme picker.
 *
 * Trust is the documented `projects["<path>"].hasTrustDialogAccepted` key
 * (https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder),
 * for this one directory, under its physical path too when a symlink leads
 * to it, as Claude Code keys projects by getcwd(): a parent or repository
 * root is never trusted, so an orchestrator directory inside a git checkout
 * may still ask.
 * `hasCompletedOnboarding` is NOT a documented setting: Claude Code's docs
 * only name it in an error message. It is set where nobody else's
 * configuration can be affected, with the documented `theme` and `tui`
 * settings beside it (seedSettings), and the guard still reports needs_setup,
 * and the prompt it waits on, should a release ignore them. Vespiary never
 * answers a screen or a prompt itself: keys typed on a pane it misread could
 * approve a permission or answer a question meant for a human.
 *
 * @param {InteractiveSeed} seed - The directory, environment and VESPIARY_HOME
 * @returns {Promise<void>}
 */
export const seedClaudeInteractive = async ({ cwd, env, vespiaryHome }) => {
  await seedSettings(env, vespiaryHome);
  const target = await claudeGlobalConfig(env);
  if (!target) {
    return;
  }

  const config = await readConfig(target);
  if (!config) {
    return;
  }

  const owned = await ownedFile(target, vespiaryHome);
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
  await writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`, {
    mode: PRIVATE_FILE_MODE,
  });
};
