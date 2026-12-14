import { assertSection, secretPaths } from "../config/settings.js";
import { isVespiaryError } from "../core/errors.js";

/** @import { Client } from './client.js' */
/** @import { Path } from '../core/value-path.js' */

const CONFLICT_RETRIES = 3;

/**
 * @typedef {object} SettingsEntry
 * @property {string} section
 * @property {any} value
 * @property {number} version
 * @property {number | null} updatedAt
 * @property {string | null} updatedBy
 */

/**
 * Read-modify-write of one section with `If-Match`, so a concurrent edit from the dashboard is never overwritten.
 * `mutate` gets a copy of the current value and returns the new full value (or changes it in place and returns
 * nothing); on a version conflict it runs again against the fresh value.
 * @param {Client} client
 * @param {string} section
 * @param {(value: any) => any} mutate
 * @returns {Promise<SettingsEntry>}
 */
export async function updateSection(client, section, mutate) {
  const name = encodeURIComponent(assertSection(section));
  for (let attempt = 1; ; attempt += 1) {
    const entry = await client.get(`/settings/${name}`);
    const draft = structuredClone(entry.value);
    const next = mutate(draft) ?? draft;
    try {
      const updated = await client.put(`/settings/${name}`, next, { headers: { "if-match": `"${entry.version}"` } });
      return updated;
    } catch (error) {
      if (!(isVespiaryError(error) && error.code === "E_CONFLICT") || attempt >= CONFLICT_RETRIES) throw error;
    }
  }
}

/**
 * Merge-patches one section (arrays replace), for commands that set a few known keys.
 * @param {Client} client
 * @param {string} section
 * @param {Record<string, unknown>} patch
 * @returns {Promise<SettingsEntry>}
 */
export function patchSection(client, section, patch) {
  return client.patch(`/settings/${encodeURIComponent(assertSection(section))}`, patch);
}

/**
 * Whether `path` (inside the section value) is a secret field, i.e. its plaintext becomes a `secret:<id>` ref.
 * @param {string} section
 * @param {any} value   the section value with the path already present
 * @param {Path} path
 */
export function isSecretPath(section, value, path) {
  const wanted = JSON.stringify(path);
  return secretPaths(section, value).some((candidate) => JSON.stringify(candidate) === wanted);
}
