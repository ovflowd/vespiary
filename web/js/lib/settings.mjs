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
 * @returns {Promise<SettingsEntry>} The section after the change
 */
export const patchSection = (section, patch, version) => {
  const headers =
    version === undefined ? undefined : { 'if-match': `"${version}"` };

  return api.patch(`/settings/${encodeURIComponent(section)}`, patch, {
    headers,
  });
};

/**
 * Whether a settings value is a stored secret: those come back as `secret:<id>`
 * references, never plaintext.
 *
 * @param {unknown} value - Any settings value
 * @returns {boolean} True for a secret reference
 */
export const isSecretRef = value =>
  typeof value === 'string' && value.startsWith('secret:');
