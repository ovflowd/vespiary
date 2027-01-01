/**
 * A backup is a file that somebody may have edited. Its settings name programs
 * that Vespiary runs at its next start and decide who signs in, so those stay
 * as they are now, and where nothing is there yet, a person is asked.
 */
import { isDeepStrictEqual } from 'node:util';

import { SETTINGS_SECTIONS } from '#config/settings.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { STORED_SCHEMAS } from './settings-guard.mjs';
import { keptByRestore } from './settings-owners.mjs';

/** @import { SettingsSection } from '#config/types.d.ts' */
/** @import { Queryable, Row } from '#store/types.d.ts' */

/**
 * Guarded as a whole: who may say yes to a landing, which only the write of the
 * setting asks about, and the chat channels, which a list names by position.
 */
const WHOLE = [['landing'], ['messaging', 'channels']];

/**
 * @param {Queryable} db - A database
 * @returns {Promise<Map<string, Row>>} Its settings rows by section
 */
export const readSettings = async db => {
  const rows = await db.all('SELECT * FROM settings');

  return new Map(rows.map(row => [String(row.key), row]));
};

/**
 * @param {SettingsSection} section - The section
 * @param {Row | undefined} row - Its row, if it has one
 * @returns {any} What the daemon reads from it, or null when it cannot
 */
const valueOf = (section, row) => {
  const stored = row ? fromJson(row.value, null) : undefined;
  const parsed = STORED_SCHEMAS[section].safeParse(stored);

  return parsed.success ? parsed.data : null;
};

/**
 * @param {any} value - A section's value
 * @param {string[]} path - A path under the section, the section first
 * @returns {any} What is there
 */
const at = (value, path) =>
  path.slice(1).reduce((found, key) => found?.[key], value);

/**
 * The guarded settings that differ between two values of a section.
 *
 * @param {SettingsSection} section - The section
 * @param {any} before - What applies now
 * @param {any} after - What would apply
 * @returns {string[][]} Their paths, the section first
 */
const differing = (section, before, after) => {
  if (before === null || after === null) {
    return isDeepStrictEqual(before, after) ? [] : [[section]];
  }

  const whole = WHOLE.filter(([name]) => name === section);
  const paths = keptByRestore(section, before, after).filter(
    path => !whole.some(([, key]) => path[1] === key)
  );

  return [
    ...paths,
    ...whole.filter(
      path => !isDeepStrictEqual(at(before, path), at(after, path))
    ),
  ];
};

/**
 * Takes one setting over from another value of its section.
 *
 * @param {any} value - The section, which is changed in place
 * @param {any} from - Where it comes from
 * @param {string[]} path - The setting, the section first
 * @returns {void}
 */
const take = (value, from, path) => {
  const keys = path.slice(1);
  const last = /** @type {string} */ (keys.pop());
  let to = value;

  for (const key of keys) {
    to[key] ??= {};
    to = to[key];
  }

  const source = at(from, path.slice(0, -1));

  if (source && Object.hasOwn(source, last)) {
    to[last] = source[last];
  } else {
    delete to[last];
  }
};

/**
 * Gives the restored database the guarded settings of the one in use.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {{ settings: Map<string, Row> }} now - The settings of the database
 * in use
 * @returns {Promise<string[]>} The settings where the backup differed, dotted
 */
export const keepSettings = async (db, now) => {
  const restored = await readSettings(db);
  /** @type {string[]} */
  const names = [];

  for (const section of SETTINGS_SECTIONS) {
    const current = now.settings.get(section);
    const backup = restored.get(section);
    const before = valueOf(section, current);
    const after = valueOf(section, backup);
    const paths = differing(section, before, after);

    if (paths.length === 0) {
      continue;
    }

    let next = before;

    // One path of the section alone means all of it.
    if (paths.every(path => path.length > 1)) {
      next = structuredClone(after);

      for (const path of paths) {
        take(next, before, path);
      }

      // The two halves may not fit together: then all of it stays as it is.
      if (!STORED_SCHEMAS[section].safeParse(next).success) {
        next = before;
      }
    }

    const value = next === null ? fromJson(current?.value, null) : next;
    const version = 1 + Math.max(0, ...[current, backup].map(versionOf));
    await db.run('DELETE FROM settings WHERE key = ?', [section]);
    await db.run(
      'INSERT INTO settings (key, value, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)',
      [
        section,
        toJson(value),
        version,
        current?.updated_at ?? Date.now(),
        current?.updated_by ?? null,
      ]
    );
    names.push(...paths.map(path => path.join('.')));
  }

  return names;
};

/**
 * @param {Row | undefined} row - A settings row
 * @returns {number} Its version, 0 without one
 */
const versionOf = row => Number(row?.version ?? 0);

/**
 * The guarded settings of a backup that are not those of a new installation,
 * for a person to look at. A command is shown, other values may be secret.
 *
 * @param {Queryable} db - The restored database
 * @param {Map<string, Row>} fresh - The settings of a new installation
 * @returns {Promise<string[]>} Such as `providers.claude.command=npm`
 */
export const settingsToAsk = async (db, fresh) => {
  const restored = await readSettings(db);

  return SETTINGS_SECTIONS.flatMap(section => {
    const before = valueOf(section, fresh.get(section));
    const after = valueOf(section, restored.get(section));

    return differing(section, before, after).map(path => {
      const name = path.join('.');

      return /(?:command|binary)$/.test(name)
        ? `${name}=${at(after, path)}`
        : name;
    });
  });
};
