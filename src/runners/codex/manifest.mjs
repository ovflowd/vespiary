import { join } from 'node:path';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';

import { DEFAULT_DAEMON_PORT, MAX_SLOTS } from '../constants.mjs';
import {
  CODEX_LOGIN_UNIT,
  CODEX_PAIR_UNIT,
  CODEX_RESET_UNIT,
  CODEX_UNIT,
  CODEX_USER_PREFIX,
} from './constants.mjs';

/** @import { CodexManifest } from '../types.d.ts' */

const absolute = z.string().regex(/^\/[\w./-]*$/, 'an absolute path');

export const codexManifestSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('codex'),
  root: absolute,
  vespiaryHome: absolute,
  daemonPort: z.number().int().min(1).max(65_535).default(DEFAULT_DAEMON_PORT),
  instances: z
    .array(
      z.strictObject({
        n: z.number().int().min(1).max(MAX_SLOTS),
        user: z.string().startsWith(CODEX_USER_PREFIX).max(32),
        uid: z.number().int().min(1),
      })
    )
    .min(1)
    .max(MAX_SLOTS),
});

/**
 * Reads the manifest `vespiary install runners --kind codex` wrote: the
 * root-owned list of instance users and units the daemon may drive. It is
 * a file of its own, so a Codex install never changes Claude's.
 *
 * @param {string} path - The manifest file
 * @returns {Promise<CodexManifest | null>} The manifest, or null when this
 * node has no Codex instances installed
 */
export const readCodexManifest = async path => {
  const text = await readTextFile(path);

  if (text === null) {
    return null;
  }

  let value;

  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalid(`codex manifest ${path} is not JSON`, undefined, error);
  }

  const parsed = codexManifestSchema.safeParse(value);

  if (!parsed.success) {
    throw invalid(`codex manifest ${path} is not valid`, parsed.error.issues);
  }

  return parsed.data;
};

/**
 * Every path the Codex units and the daemon agree on, under the root.
 *
 * @param {Pick<CodexManifest, 'root'>} manifest - The root
 * @returns The layout
 */
export const codexLayout = ({ root }) => ({
  root,
  binDir: join(root, 'bin'),
  binary: join(root, 'bin', 'codex'),
  logsDir: join(root, 'logs'),
  /**
   * Pairing and sign-in output, in a directory of root's. The daemon reads
   * and empties the files in it.
   */
  outDir: join(root, 'out'),
  /**
   * An instance user's home; its CODEX_HOME is `.codex` inside.
   *
   * @param {number} n - The instance
   * @returns {string} The directory
   */
  home: n => join(root, 'home', String(n)),
  /**
   * An instance's CODEX_HOME: its ChatGPT login, threads and pairings.
   *
   * @param {number} n - The instance
   * @returns {string} The directory
   */
  codexHome: n => join(root, 'home', String(n), '.codex'),
  /**
   * The working directory of an instance's server.
   *
   * @param {number} n - The instance
   * @returns {string} The directory
   */
  work: n => join(root, 'work', String(n)),
  /**
   * Files the daemon writes for an instance: its flags, config and token.
   *
   * @param {number} n - The instance
   * @returns {string} The directory
   */
  config: n => join(root, 'config', String(n)),
  /**
   * The server's log, appended by systemd.
   *
   * @param {number} n - The instance
   * @returns {string} The file
   */
  log: n => join(root, 'logs', `codex-${n}.log`),
  /**
   * What the last `pair --json` printed.
   *
   * @param {number} n - The instance
   * @returns {string} The file
   */
  pairOut: n => join(root, 'out', `pair-${n}.json`),
  /**
   * What the running or last sign-in printed.
   *
   * @param {number} n - The instance
   * @returns {string} The file
   */
  loginOut: n => join(root, 'out', `login-${n}.txt`),
});

/**
 * The server unit of one instance.
 *
 * @param {number} n - The instance
 * @returns {string} The unit name
 */
export const codexUnit = n => `${CODEX_UNIT}@${n}.service`;

/**
 * The pairing oneshot of one instance.
 *
 * @param {number} n - The instance
 * @returns {string} The unit name
 */
export const codexPairUnit = n => `${CODEX_PAIR_UNIT}@${n}.service`;

/**
 * The sign-in unit of one instance.
 *
 * @param {number} n - The instance
 * @returns {string} The unit name
 */
export const codexLoginUnit = n => `${CODEX_LOGIN_UNIT}@${n}.service`;

/**
 * The reset oneshot of one instance.
 *
 * @param {number} n - The instance
 * @returns {string} The unit name
 */
export const codexResetUnit = n => `${CODEX_RESET_UNIT}@${n}.service`;
