import { isDeepStrictEqual } from 'node:util';

import { storedLanding } from '#config/sections/landing.mjs';
import { storedMergeQueue } from '#config/sections/merge-queue.mjs';
import { SECTION_SCHEMAS } from '#config/settings.mjs';
import { conflict, invalid } from '#core/errors.mjs';

/** @import { SettingsSection } from '#config/types.d.ts' */
/**
 * @import {
 *   SettingsDeps,
 *   SettingsEntry,
 *   SettingsWriteOptions,
 * } from './types.d.ts'
 */

/** What reads a stored row, which may differ from what a write accepts. */
export const STORED_SCHEMAS = {
  ...SECTION_SCHEMAS,
  mergeQueue: storedMergeQueue,
  landing: storedLanding,
};

/** Sections whose defaults would let more happen than what is stored. */
const NEEDED = /** @type {Partial<Record<SettingsSection, string>>} */ ({
  gitPolicy: 'Cannot determine Git policy',
  landing: 'Cannot determine the landing approval rule',
});

/**
 * Refuses to go on with defaults, or to overwrite what cannot be read.
 *
 * @param {SettingsSection} section - A section that does not validate
 * @returns {void}
 * @throws {VespiaryError} E_INVALID for such a section
 */
export const assertNotNeeded = section => {
  if (NEEDED[section]) {
    throw invalid(NEEDED[section]);
  }
};

/**
 * Marks a stored section that no longer validates, and says so in the log
 * once. Only `messaging`: a channel of a platform this version does not know
 * makes the whole section invalid, and a save would then delete every channel.
 *
 * @param {SettingsDeps} deps - The log, and the sections already in it
 * @param {SettingsSection} section - The section
 * @returns {Pick<SettingsEntry, 'unreadable'>} The mark, if the section gets
 * one
 */
export const markUnreadable = ({ log, warned }, section) => {
  if (section !== 'messaging') {
    return {};
  }

  if (!warned.has(section)) {
    warned.add(section);
    log.warn(
      { section },
      'Settings come from a newer Vespiary: using defaults, refusing changes until this node is updated'
    );
  }

  return { unreadable: true };
};

/**
 * Refuses a change made from the defaults an unreadable section shows, which
 * would delete what a newer version stored there.
 *
 * @param {SettingsEntry} entry - The section as read
 * @returns {void}
 * @throws {VespiaryError} E_INVALID when the section is unreadable
 */
export const assertReadable = entry => {
  if (entry.unreadable) {
    throw invalid(
      'These settings come from a newer Vespiary. Update this node first'
    );
  }
};

/**
 * Refuses a write to an unreadable section, unless it replaces the section on
 * purpose, and one made from another version than the stored one. A
 * replacement naming the version it read, such as the CLI's edits, was made
 * from the defaults an unreadable section shows, except for a reset.
 *
 * @param {SettingsEntry} current - The section as read
 * @param {unknown} patch - The patch, or the whole value
 * @param {SettingsWriteOptions} options - How to apply the patch
 * @returns {void}
 * @throws {VespiaryError} E_INVALID when the section is unreadable,
 * E_CONFLICT when its version differs
 */
export const assertWritable = (current, patch, options) => {
  const { section, value, version } = current;
  const expectedVersion = options.expectedVersion ?? null;
  const deliberate =
    options.replace &&
    (expectedVersion === null || isDeepStrictEqual(patch, {}));

  if (!deliberate) {
    assertReadable(current);
  }

  if (expectedVersion !== null && expectedVersion !== version) {
    throw conflict(
      `settings section ${section} changed (version ${version}, expected ${expectedVersion})`,
      { version, current: { value, revision: version } }
    );
  }
};
