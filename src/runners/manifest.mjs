import { join } from 'node:path';

import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';

import {
  DEFAULT_DAEMON_PORT,
  MAX_SLOTS,
  ORCHESTRATOR_UNIT,
  SLOT_UNIT,
  SLOT_USER_PREFIX,
} from './constants.mjs';
import { CI_UNIT, CI_USER_PREFIX } from './github/constants.mjs';

/** @import { RunnerManifest } from './types.d.ts' */

const port = z.number().int().min(1024).max(65_535);
const absolute = z.string().regex(/^\/[\w./-]*$/, 'an absolute path');

/**
 * The GitHub Actions part of an install: slot users, Docker mode,
 * architecture and limits. A satellite reports its own to the primary in
 * this shape.
 */
export const githubInstallSchema = z.strictObject({
  slots: z
    .array(
      z.strictObject({
        n: z.number().int().min(1).max(MAX_SLOTS),
        user: z.string().startsWith(CI_USER_PREFIX).max(32),
        uid: z.number().int().min(1),
      })
    )
    .min(1)
    .max(MAX_SLOTS),
  docker: z.enum(['none', 'rootless']),
  arch: z.enum(['x64', 'arm64']),
  memoryMax: z.string().regex(/^\d+[KMGT]?$/),
  cpuQuota: z.string().regex(/^\d+%$/),
});

export const manifestSchema = z.strictObject({
  version: z.literal(1),
  root: absolute,
  vespiaryHome: absolute,
  kinds: z.array(z.string().min(1).max(32)).min(1),
  // No session may bind it. Manifests written before it was recorded name
  // none, and the daemon then listened on the default.
  daemonPort: port.default(DEFAULT_DAEMON_PORT),
  // The Claude kind's orchestrator and slots; a node that runs only
  // GitHub Actions has none.
  orchestrator: z
    .strictObject({
      user: z.string().min(1).max(32),
      uid: z.number().int().min(1),
      healthPort: port,
    })
    .optional(),
  slots: z
    .array(
      z.strictObject({
        n: z.number().int().min(1).max(MAX_SLOTS),
        user: z.string().startsWith(SLOT_USER_PREFIX).max(32),
        uid: z.number().int().min(1),
        healthPort: port,
      })
    )
    .max(MAX_SLOTS)
    .default([]),
  // GitHub Actions slots: users, Docker mode, architecture and limits.
  github: githubInstallSchema.optional(),
});

/**
 * Reads the manifest `vespiary install runners` wrote. It is the root-owned
 * record of what exists on this node, so the daemon never touches a unit or
 * a user it did not install.
 *
 * @param {string} path - The manifest file
 * @returns {Promise<RunnerManifest | null>} The manifest, or null when this
 * node has no runners installed
 */
export const readManifest = path =>
  readValidatedManifest(path, manifestSchema, 'runner');

/**
 * Every path the units, the hook and the daemon agree on, under the
 * manifest's root.
 *
 * @param {Pick<RunnerManifest, 'root' | 'vespiaryHome'>} manifest - The roots
 * @returns {{ root: string;
 * binDir: string;
 * binary: string;
 * hooksDir: string;
 * resetScript: string;
 * ordersDir: string;
 * skeleton: string;
 * orchestratorDir: string;
 * slotsFile: string;
 * slotConfig: (n: number) => string;
 * slotHome: (n: number) => string;
 * slotWork: (n: number) => string;
 * secretsDir: string;
 * secretFile: (kind: string) => string;
 * logsDir: string;
 * ciDir: string;
 * ciBin: string;
 * ciSkeleton: string;
 * ciSlot: (n: number) => string;
 * ciHome: (n: number) => string;
 * ciState: (n: number) => string;
 * ciEnv: (n: number) => string;
 * }} The runner directory layout with helpers for individual slots.
 */
export const runnerLayout = ({ root, vespiaryHome }) => ({
  root,
  binDir: join(root, 'bin'),
  binary: join(root, 'bin', 'claude'),
  hooksDir: join(root, 'hooks'),
  resetScript: join(root, 'bin', 'session-reset'),
  ordersDir: join(root, 'orders'),
  skeleton: join(root, 'skel'),
  orchestratorDir: join(root, 'config', 'orchestrator'),
  slotsFile: join(root, 'config', 'orchestrator', 'slots'),
  /**
   * A slot's config dir: `SELF_HOSTED_RUNNER_HOST_CONFIG_DIR`, readable by the
   * slot user only.
   *
   * @param {number} n - The slot
   * @returns {string} The directory
   */
  slotConfig: n => join(root, 'config', `slot-${n}`),
  /**
   * A slot user's home, reset between sessions.
   *
   * @param {number} n - The slot
   * @returns {string} The directory
   */
  slotHome: n => join(root, 'home', String(n)),
  /**
   * Where a slot's sessions check repositories out.
   *
   * @param {number} n - The slot
   * @returns {string} The directory
   */
  slotWork: n => join(root, 'work', String(n)),
  secretsDir: join(vespiaryHome, 'runners'),
  /**
   * The environment secret of a kind, written by the daemon; root checks
   * it and copies it for the orchestrator at each start.
   *
   * @param {string} kind - The runner kind
   * @returns {string} The file
   */
  secretFile: kind => join(vespiaryHome, 'runners', kind, 'environment-secret'),
  logsDir: join(root, 'logs'),
  ciDir: join(root, 'ci'),
  ciBin: join(root, 'ci', 'bin'),
  ciSkeleton: join(root, 'ci', 'skel'),
  /**
   * A GitHub slot's own files: the runner copy, its work folder and its tool
   * cache, emptied after each job.
   *
   * @param {number} n - The slot
   * @returns {string} The directory
   */
  ciSlot: n => join(root, 'ci', 'slots', String(n)),
  /**
   * A GitHub slot user's home, reset after each job.
   *
   * @param {number} n - The slot
   * @returns {string} The directory
   */
  ciHome: n => join(root, 'ci', 'home', String(n)),
  /**
   * What the last cleanup of a GitHub slot did, written by root.
   *
   * @param {number} n - The slot
   * @returns {string} The file
   */
  ciState: n => join(root, 'ci', 'state', String(n)),
  /**
   * The environment file of a GitHub slot's next start: its single-use JIT
   * config, readable by the daemon only, deleted once the unit runs.
   *
   * @param {number} n - The slot
   * @returns {string} The file
   */
  ciEnv: n => join(vespiaryHome, 'runners', 'github', `slot-${n}.env`),
});

/**
 * The Claude orchestrator of an install, or an error on a node that only
 * runs GitHub Actions.
 *
 * @param {RunnerManifest} manifest - The install
 * @returns {NonNullable<RunnerManifest['orchestrator']>} The orchestrator
 */
export const orchestratorOf = manifest => {
  if (!manifest.orchestrator) {
    throw invalid(
      'this install has no Claude runner slots: run vespiary install runners --instances <n>'
    );
  }

  return manifest.orchestrator;
};

/**
 * The systemd unit of a kind's vendor orchestrator.
 *
 * @param {string} kind - The runner kind
 * @returns {string} The unit name
 */
export const orchestratorUnit = kind => `${ORCHESTRATOR_UNIT}@${kind}.service`;

/**
 * The systemd unit of one slot.
 *
 * @param {number} n - The slot
 * @returns {string} The unit name
 */
export const slotUnit = n => `${SLOT_UNIT}@${n}.service`;

/**
 * The systemd unit of one GitHub Actions slot.
 *
 * @param {number} n - The slot
 * @returns {string} The unit name
 */
export const ciUnit = n => `${CI_UNIT}@${n}.service`;

/**
 * The log file of the orchestrator, or of one slot.
 *
 * @param {ReturnType<typeof runnerLayout>} layout - The paths
 * @param {string} kind - The runner kind
 * @param {number | null} slot - The slot, or null for the orchestrator
 * @returns {string} The file
 */
export const logFile = (layout, kind, slot) => {
  if (kind === 'github') {
    return join(layout.logsDir, `ci-${slot ?? 1}.log`);
  }

  return join(
    layout.logsDir,
    slot === null ? `orchestrator-${kind}.log` : `slot-${slot}.log`
  );
};

/** Distinguish missing files, malformed JSON and invalid records.
 * @template T
 * @param {string} path - Manifest file
 * @param {z.ZodType<T>} schema - Provider schema
 * @param {string} label - Provider in diagnostics
 * @returns {Promise<T|null>} Validated record or null if absent
 */
export const readValidatedManifest = async (path, schema, label) => {
  const text = await readTextFile(path);

  if (text === null) {
    return null;
  }

  let value;

  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalid(`${label} manifest ${path} is not JSON`, undefined, error);
  }

  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    throw invalid(
      `${label} manifest ${path} is not valid`,
      parsed.error.issues
    );
  }

  return parsed.data;
};
