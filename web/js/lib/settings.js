import { api } from "./api.js";

/**
 * @typedef {object} SettingsEntry
 * @property {string} section
 * @property {any} value
 * @property {number} version
 * @property {number | null} updatedAt
 * @property {string | null} updatedBy
 */

/**
 * @param {string} section
 * @returns {Promise<SettingsEntry>}
 */
export async function loadSection(section) {
  const entry = await api.get(`/settings/${encodeURIComponent(section)}`);
  return /** @type {SettingsEntry} */ (entry);
}

/**
 * Merge-patches a settings section with optimistic concurrency: the patch only applies to the version it was
 * computed from (409 if someone else changed it meanwhile).
 * @param {string} section
 * @param {Record<string, unknown>} patch
 * @param {number} [version]
 * @returns {Promise<SettingsEntry>}
 */
export async function patchSection(section, patch, version) {
  const headers = version === undefined ? undefined : { "if-match": `"${version}"` };
  const entry = await api.patch(`/settings/${encodeURIComponent(section)}`, patch, { headers });
  return /** @type {SettingsEntry} */ (entry);
}
