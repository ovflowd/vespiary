import { invalid } from '#core/errors.mjs';
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_FIRST_UID,
  DEFAULT_HEALTH_PORT,
  DEFAULT_RUNNERS_ROOT,
  MAX_SLOTS,
  ORCHESTRATOR_USER,
  SLOT_USER_PREFIX,
} from '#runners/constants.mjs';

/** @import { InstallOptions, RunnerManifest } from '#runners/types.d.ts' */

/**
 * Fills in the install's defaults and checks them.
 *
 * @param {Partial<InstallOptions>} options - What the admin gave
 * @returns {InstallOptions} The options
 */
export const installOptions = options => {
  const resolved = {
    instances: options.instances ?? 1,
    root: options.root ?? DEFAULT_RUNNERS_ROOT,
    vespiaryHome: options.vespiaryHome ?? '/var/lib/vespiary',
    vespiaryUser: options.vespiaryUser ?? 'vespiary',
    healthPort: options.healthPort ?? DEFAULT_HEALTH_PORT,
    daemonPort: options.daemonPort ?? DEFAULT_DAEMON_PORT,
    firstUid: options.firstUid ?? DEFAULT_FIRST_UID,
    memoryMax: options.memoryMax ?? '4G',
    cpuQuota: options.cpuQuota ?? '200%',
    binary: options.binary ?? '/usr/local/bin/claude',
    kinds: options.kinds ?? ['claude'],
  };

  checkAccounts(resolved);
  checkLimits(resolved);

  return resolved;
};

/**
 * Refuses options that would render a broken or unsafe unit.
 *
 * @param {InstallOptions} resolved - The options
 * @returns {void}
 */
export const checkAccounts = resolved => {
  if (resolved.instances < 1 || resolved.instances > MAX_SLOTS) {
    throw invalid(`--instances must be 1 to ${MAX_SLOTS}`);
  }

  for (const path of [resolved.root, resolved.vespiaryHome, resolved.binary]) {
    if (!/^\/[\w./-]+$/.test(path)) {
      throw invalid(`${path} is not a plain absolute path`);
    }
  }

  // It is written into root's scripts and the polkit rule.
  if (!/^[a-z_][\w-]{0,31}$/.test(resolved.vespiaryUser)) {
    throw invalid(`${resolved.vespiaryUser} is not a user name`);
  }
};

/** Validate the systemd limits after any provider-specific path checks.
 * @param {InstallOptions} resolved - Requested resource limits
 */
export const checkLimits = resolved => {
  if (!/^\d+[KMGT]?$/.test(resolved.memoryMax)) {
    throw invalid('--memory takes a size such as 4G');
  }

  if (!/^\d+%$/.test(resolved.cpuQuota)) {
    throw invalid('--cpu takes a percentage such as 200%');
  }
};

/**
 * The manifest an install writes: what the daemon may drive on this node.
 *
 * @param {InstallOptions} options - The install
 * @returns {RunnerManifest} The manifest
 */
export const installManifest = options => ({
  version: 1,
  root: options.root,
  vespiaryHome: options.vespiaryHome,
  kinds: options.kinds,
  daemonPort: options.daemonPort,
  orchestrator: {
    user: ORCHESTRATOR_USER,
    uid: options.firstUid - 1,
    healthPort: options.healthPort,
  },
  slots: Array.from({ length: options.instances }, (_, index) => ({
    n: index + 1,
    user: `${SLOT_USER_PREFIX}${index + 1}`,
    uid: options.firstUid + index,
    healthPort: options.healthPort + index + 1,
  })),
});
