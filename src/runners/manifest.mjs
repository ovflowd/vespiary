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

/** @import { RunnerManifest } from './types.d.ts' */

const port = z.number().int().min(1024).max(65_535);
const absolute = z.string().regex(/^\/[\w./-]*$/, 'an absolute path');

export const manifestSchema = z.strictObject({
  version: z.literal(1),
  root: absolute,
  vespiaryHome: absolute,
  kinds: z.array(z.string().min(1).max(32)).min(1),
  // No session may bind it. Manifests written before it was recorded name
  // none, and the daemon then listened on the default.
  daemonPort: port.default(DEFAULT_DAEMON_PORT),
  orchestrator: z.strictObject({
    user: z.string().min(1).max(32),
    uid: z.number().int().min(1),
    healthPort: port,
  }),
  slots: z
    .array(
      z.strictObject({
        n: z.number().int().min(1).max(MAX_SLOTS),
        user: z.string().startsWith(SLOT_USER_PREFIX).max(32),
        uid: z.number().int().min(1),
        healthPort: port,
      })
    )
    .min(1)
    .max(MAX_SLOTS),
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
export const readManifest = async path => {
  const text = await readTextFile(path);

  if (text === null) {
    return null;
  }

  let value;

  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalid(`runner manifest ${path} is not JSON`, undefined, error);
  }

  const parsed = manifestSchema.safeParse(value);

  if (!parsed.success) {
    throw invalid(`runner manifest ${path} is not valid`, parsed.error.issues);
  }

  return parsed.data;
};

/**
 * Every path the units, the hook and the daemon agree on, under the
 * manifest's root.
 *
 * @param {Pick<RunnerManifest, 'root' | 'vespiaryHome'>} manifest - The roots
 * @returns The layout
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
   * The environment secret of a kind, written by the daemon and read by
   * systemd as root into the orchestrator's credentials.
   *
   * @param {string} kind - The runner kind
   * @returns {string} The file
   */
  secretFile: kind => join(vespiaryHome, 'runners', kind, 'environment-secret'),
  logsDir: join(root, 'logs'),
});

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
 * The log file of the orchestrator, or of one slot.
 *
 * @param {ReturnType<typeof runnerLayout>} layout - The paths
 * @param {string} kind - The runner kind
 * @param {number | null} slot - The slot, or null for the orchestrator
 * @returns {string} The file
 */
export const logFile = (layout, kind, slot) =>
  join(
    layout.logsDir,
    slot === null ? `orchestrator-${kind}.log` : `slot-${slot}.log`
  );
