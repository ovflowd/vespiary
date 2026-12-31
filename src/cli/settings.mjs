import { assertSection, secretPaths } from '#config/settings.mjs';
import { hasErrorCode } from '#core/errors.mjs';

import { enc } from './arguments.mjs';
import { CONFLICT_RETRIES } from './constants.mjs';

/** @import { Path } from '#core/value-path.mjs' */
/** @import { Client, Output, SettingsEntry } from './types.d.ts' */

/**
 * The route of one settings section.
 *
 * @param {string} section - The section name, validated
 * @returns {string} `/settings/<section>`
 */
const sectionRoute = section => `/settings/${enc(assertSection(section))}`;

/**
 * Whether an error is a lost `If-Match` race.
 *
 * @param {unknown} error - The error
 * @returns {boolean} True for `E_CONFLICT`
 */
const isConflict = error =>
  hasErrorCode(error, 'E_CONFLICT') && !needsForce(error);

/**
 * Whether the daemon refused a write that would end live work until it is
 * confirmed, such as turning Codex runners off while they run.
 *
 * @param {unknown} error - The error
 * @returns {boolean} True when `?force=true` would let it through
 */
const needsForce = error =>
  hasErrorCode(error, 'E_CONFLICT') &&
  /** @type {any} */ (error).details?.confirm === 'force';

/**
 * Read-modify-write of one section with `If-Match`, so a concurrent edit from
 * the dashboard is never overwritten. `mutate` gets a copy of the current
 * value and returns the new full value (or changes it in place and returns
 * nothing); on a version conflict it runs again against the fresh value.
 *
 * @param {Client} client - The daemon
 * @param {string} section - The section name
 * @param {(value: any) => any} mutate - Computes the new value
 * @param {{ force?: boolean }} [options] - Whether a write that ends live
 * work was confirmed
 * @returns {Promise<SettingsEntry>} The stored section
 */
export const updateSection = async (client, section, mutate, options = {}) => {
  const route = sectionRoute(section);
  const target = options.force ? `${route}?force=true` : route;

  for (let attempt = 1; ; attempt += 1) {
    const entry = await client.get(route);
    const draft = structuredClone(entry.value);
    const next = mutate(draft) ?? draft;

    try {
      const updated = await client.put(target, next, {
        headers: { 'if-match': `"${entry.version}"` },
      });

      return updated;
    } catch (error) {
      if (!isConflict(error) || attempt >= CONFLICT_RETRIES) {
        throw error;
      }
    }
  }
};

/**
 * `updateSection`, asking first when the daemon says the write ends live
 * work, then sending it again confirmed.
 *
 * @param {{ confirm(question: string): Promise<void> }} ctx - The command
 * context
 * @param {Client} client - The daemon
 * @param {string} section - The section name
 * @param {(value: any) => any} mutate - Computes the new value
 * @returns {Promise<SettingsEntry>} The stored section
 */
export const updateSectionConfirmed = async (ctx, client, section, mutate) => {
  try {
    const entry = await updateSection(client, section, mutate);

    return entry;
  } catch (error) {
    if (!needsForce(error)) {
      throw error;
    }

    await ctx.confirm(`${/** @type {Error} */ (error).message}. Go on?`);

    const entry = await updateSection(client, section, mutate, {
      force: true,
    });

    return entry;
  }
};

/**
 * Merge-patches one section (arrays replace), for commands that set a few
 * known keys.
 *
 * @param {Client} client - The daemon
 * @param {string} section - The section name
 * @param {Record<string, unknown>} patch - The JSON merge patch
 * @returns {Promise<SettingsEntry>} The stored section
 */
export const patchSection = (client, section, patch) =>
  client.patch(sectionRoute(section), patch);

/**
 * Whether `path` (inside the section value) is a secret field, whose plaintext
 * becomes a `secret:<id>` ref.
 *
 * @param {string} section - The section name
 * @param {any} value - The section value, with the path already present
 * @param {Path} path - The path inside the section
 * @returns {boolean} True for a secret field
 */
export const isSecretPath = (section, value, path) => {
  const wanted = JSON.stringify(path);

  return secretPaths(section, value).some(
    candidate => JSON.stringify(candidate) === wanted
  );
};

/**
 * The JSON Schema of one settings section.
 *
 * @param {Client} client - The daemon
 * @param {string} section - The section
 * @returns {Promise<any>} The schema, or null
 */
export const sectionSchema = async (client, section) => {
  const body = await client.get('/settings/schema');

  return body.sections?.[section] ?? null;
};

/**
 * Says what a satellite's primary sets beside the values just printed. On
 * stderr, so a script still reads only the node's own value.
 *
 * @param {Pick<Output, 'warn'>} out - The output
 * @param {unknown} value - The primary's value, undefined without one
 * @returns {void}
 */
export const notePrimary = (out, value) => {
  if (value !== undefined) {
    out.warn(`the primary sets ${JSON.stringify(value)}`);
  }
};
