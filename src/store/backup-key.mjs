/**
 * The key that backups are encrypted with: 256 random bits of its own, not the
 * master key, kept in the data directory where only the daemon's user reads.
 * A person saves it once, as without it a backup is lost.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { BACKUP_KEY_FILE } from '#core/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { readFileOrNull } from '#core/fs.mjs';

import { keyId } from './backup-seal.mjs';

/** @import { BackupKey } from './types.d.ts' */

export { BACKUP_KEY_FILE };

/**
 * @param {Buffer} key - A key
 * @returns {string} It as a person saves it, in eight groups
 */
export const formatKey = key =>
  /** @type {string[]} */ (key.toString('hex').match(/.{8}/g)).join('-');

/**
 * Reads a key as a person gives it back, or a copied `backup.key`. The message
 * never repeats what was given.
 *
 * @param {string} text - The key
 * @returns {Buffer} Its bytes
 */
export const parseKey = text => {
  let given = text.trim();

  if (given.startsWith('{')) {
    try {
      given = String(JSON.parse(given).key);
    } catch {
      given = '';
    }
  }

  const hex = given.replaceAll(/[\s-]/g, '').toLowerCase();

  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw invalid(
      'that is not a backup key: it is 64 characters of 0-9 and a-f, in groups'
    );
  }

  return Buffer.from(hex, 'hex');
};

/**
 * @param {string} home - The data directory
 * @returns {Promise<BackupKey | null>} The key, or null when none was made
 */
export const readBackupKey = async home => {
  const file = join(home, BACKUP_KEY_FILE);
  const text = await readFileOrNull(file);

  if (text === null) {
    return null;
  }

  // A new key in its place would hide that the old backups are lost.
  try {
    const { createdAt, shownAt } = JSON.parse(text);
    const key = parseKey(text);

    return { key, id: keyId(key), createdAt, shownAt };
  } catch {
    throw invalid(
      `${file} is damaged: put the saved key back into it, or move it away to make a new one`
    );
  }
};

/**
 * The key to open a backup with: the one a person typed, else the node's own.
 *
 * @param {string} home - The data directory
 * @param {string} [typed] - A typed key
 * @returns {Promise<Buffer | null>} It, or null when there is neither
 */
export const keyFor = async (home, typed) => {
  if (typed) {
    return parseKey(typed);
  }

  const held = await readBackupKey(home);

  return held?.key ?? null;
};

/**
 * @param {string} home - The data directory
 * @param {Pick<BackupKey, 'key' | 'createdAt' | 'shownAt'>} held - The key
 * @returns {Promise<BackupKey>} It, once saved
 */
const save = async (home, { key, createdAt, shownAt }) => {
  await writeFileAtomic(
    join(home, BACKUP_KEY_FILE),
    `${JSON.stringify({ key: formatKey(key), createdAt, shownAt })}\n`,
    { mode: 0o600 }
  );

  return { key, id: keyId(key), createdAt, shownAt };
};

/**
 * Makes a new key in place of any there is. Backups made before open only
 * with the key they were made with.
 *
 * @param {string} home - The data directory
 * @param {number} now - The time
 * @returns {Promise<BackupKey>} The new key
 */
export const newBackupKey = async (home, now) => {
  const made = await save(home, {
    key: randomBytes(32),
    createdAt: now,
    shownAt: null,
  });

  return made;
};

/**
 * The key, made at the first backup.
 *
 * @param {string} home - The data directory
 * @param {number} now - The time
 * @returns {Promise<BackupKey>} The key
 */
export const ensureBackupKey = async (home, now) => {
  const held = await readBackupKey(home);

  if (held) {
    return held;
  }

  const made = await newBackupKey(home, now);

  return made;
};

/**
 * Notes that somebody was shown the key.
 *
 * @param {string} home - The data directory
 * @param {BackupKey} held - The key
 * @param {number} now - The time
 * @returns {Promise<void>}
 */
export const markKeyShown = async (home, held, now) => {
  if (held.shownAt === null) {
    await save(home, { ...held, shownAt: now });
  }
};
