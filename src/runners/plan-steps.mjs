import { SUBID_COUNT } from './constants.mjs';
/** @import { InstallStep } from './types.d.ts' */
/**
 * A step that runs a command unless a check command succeeds first.
 *
 * @param {string} why - What it is for
 * @param {string[]} argv - The command
 * @returns {InstallStep} The step
 */
export const run = (why, argv) => ({ kind: 'run', argv, why });

/**
 * A step that creates a directory with an owner and a mode.
 *
 * @param {string} path - The directory
 * @param {string} owner - Its owner
 * @param {string} group - Its group
 * @param {number} mode - Its mode
 * @returns {InstallStep} The step
 */
export const dir = (path, owner, group, mode) => ({
  kind: 'dir',
  path,
  owner,
  group,
  mode,
});

/**
 * A step that writes a root-owned file.
 *
 * @param {string} path - The file
 * @param {string} content - Its contents
 * @param {number} [mode] - Its mode
 * @returns {InstallStep} The step
 */
export const file = (path, content, mode = 0o644) => ({
  kind: 'write',
  path,
  content,
  mode,
});

/** Each slot owns a separate block within its provider's allocation.
 * @param {number} base - First subordinate ID
 * @param {number} n - One-based slot number
 * @returns {string} The inclusive subordinate-ID interval for the slot.
 */
export const subordinateRange = (base, n) => {
  const first = base + (n - 1) * SUBID_COUNT;
  return `${first}-${first + SUBID_COUNT - 1}`;
};

/** Keep slot users out of both system schedulers.
 * @param {{user:string}[]} slots - Installed accounts
 * @returns {InstallStep[]} Entries in file order
 */
export const denyScheduling = slots =>
  ['/etc/cron.deny', '/etc/at.deny'].flatMap(path =>
    slots.map(slot => ({
      kind: /** @type {const} */ ('line'),
      path,
      line: slot.user,
    }))
  );

/** Seed the template used when resetting a slot.
 * @param {string} why - Provider-specific description
 * @param {string} path - Template directory
 * @returns {InstallStep}
 * The install step that copies the default skeleton into the slot.
 */
export const copySkeleton = (why, path) =>
  run(why, ['cp', '-rT', '/etc/skel', path]);
