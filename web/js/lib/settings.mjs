import { api } from './api.mjs';

/** @import { SettingsEntry } from '../types.d.ts' */

/**
 * Reads one settings section.
 *
 * @param {string} section - Section name, e.g. `orchestrator`
 * @returns {Promise<SettingsEntry>} Its value and version
 */
export const loadSection = section =>
  api.get(`/settings/${encodeURIComponent(section)}`);

/**
 * Merge-patches a settings section with optimistic concurrency: the patch only
 * applies to the version it was computed from (409 if someone else changed it
 * meanwhile).
 *
 * @param {string} section - Section name
 * @param {Record<string, unknown>} patch - JSON merge patch of its value
 * @param {number} [version] - The version the patch was computed from; omitted
 * applies unconditionally
 * @param {{ force?: boolean }} [options] - Whether a change that ends live
 * work, such as turning Codex runners off while they run, was confirmed
 * @returns {Promise<SettingsEntry>} The section after the change
 */
export const patchSection = (section, patch, version, options = {}) => {
  const headers =
    version === undefined ? undefined : { 'if-match': `"${version}"` };
  const name = encodeURIComponent(section);

  if (options.force) {
    return api.patch(`/settings/${name}?force=true`, patch, { headers });
  }

  return api.patch(`/settings/${name}`, patch, { headers });
};

/**
 * Whether the daemon refused a change until it is confirmed, because it
 * would end live work.
 *
 * @param {unknown} error - What a save threw
 * @returns {boolean} True when the same change with `force` would apply
 */
export const needsForce = error =>
  /** @type {any} */ (error)?.status === 409 &&
  /** @type {any} */ (error)?.details?.confirm === 'force';

/**
 * Whether a settings value is a stored secret: those come back as `secret:<id>`
 * references, never plaintext.
 *
 * @param {unknown} value - Any settings value
 * @returns {boolean} True for a secret reference
 */
export const isSecretRef = value =>
  typeof value === 'string' && value.startsWith('secret:');
