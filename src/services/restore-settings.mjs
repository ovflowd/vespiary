/**
 * A backup is a file that somebody may have edited. Its settings name programs
 * that Vespiary runs at its next start and decide who signs in, so those stay
 * as they are now, and where nothing is there yet, a person is asked.
 */
import { isDeepStrictEqual } from 'node:util';

import { SETTINGS_SECTIONS, secretPaths } from '#config/settings.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { isSecretRef, refToId } from './secrets.mjs';
import { STORED_SCHEMAS } from './settings-guard.mjs';
import { protectedSettings } from './settings-owners.mjs';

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
  const paths = protectedSettings(section, before, after).filter(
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
 * @param {Queryable} db - The restored database
 * @param {Row} row - A secret as the database in use holds it
 * @returns {Promise<void>}
 */
const putSecret = async (db, row) => {
  await db.run('DELETE FROM secrets WHERE id = ?', [row.id]);
  await db.run(
    'INSERT INTO secrets (id, kind, label, nonce, ciphertext, tag, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      row.id,
      row.kind,
      row.label,
      row.nonce,
      row.ciphertext,
      row.tag,
      row.created_at,
      row.updated_at,
    ]
  );
};

/**
 * Brings the secrets that the kept settings name, such as a chat token.
 *
 * @param {Queryable} db - The restored database
 * @param {Array<[SettingsSection, any]>} sections - The sections written
 * @param {Row[]} secrets - The secrets of the database in use
 * @returns {Promise<void>}
 */
const keepSecrets = async (db, sections, secrets) => {
  const rows = new Map(secrets.map(row => [row.id, row]));
  const refs = sections.flatMap(([section, value]) =>
    secretPaths(section, value)
      .map(path => path.reduce((found, key) => found?.[key], value))
      .filter(ref => isSecretRef(ref))
  );

  for (const ref of new Set(refs)) {
    const row = rows.get(refToId(ref));

    if (row) {
      await putSecret(db, row);
    }
  }
};

/**
 * Gives the restored database the guarded settings of the one in use.
 *
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {{ settings: Map<string, Row>, secrets: Row[] }} now - The settings
 * and secrets of the database in use
 * @returns {Promise<string[]>} The settings where the backup differed, dotted
 */
export const keepSettings = async (db, now) => {
  const restored = await readSettings(db);
  /** @type {string[]} */
  const names = [];
  /** @type {Array<[SettingsSection, any]>} */
  const written = [];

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
    written.push([section, value]);
    names.push(...paths.map(path => path.join('.')));
  }

  await keepSecrets(db, written, now.secrets);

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
