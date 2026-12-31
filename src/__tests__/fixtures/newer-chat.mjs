import { DatabaseSync } from 'node:sqlite';

import { SQLITE_BUSY_TIMEOUT_MS } from '#store/constants.mjs';

/**
 * Stores chat settings only a newer version can read, past the settings
 * service, which would refuse them.
 *
 * @param {string} path - The SQLite file
 * @param {Record<string, unknown>} [extra] - More of the section
 * @returns {string} The stored value
 */
export const storeNewerChat = (path, extra = {}) => {
  const value = JSON.stringify({
    channels: [{ id: 'phone', platform: 'carrier-pigeon' }],
    ...extra,
  });
  // The daemon may be writing.
  const db = new DatabaseSync(path, { timeout: SQLITE_BUSY_TIMEOUT_MS });

  try {
    db.prepare(
      `INSERT INTO settings (key, value, version, updated_at) VALUES ('messaging', ?, 7, 1)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`
    ).run(value);
  } finally {
    db.close();
  }

  return value;
};

/**
 * The chat settings as stored.
 *
 * @param {string} path - The SQLite file
 * @returns {unknown} The stored value
 */
export const storedChat = path => {
  const db = new DatabaseSync(path, { readOnly: true });

  try {
    return db
      .prepare("SELECT value FROM settings WHERE key = 'messaging'")
      .get()?.value;
  } finally {
    db.close();
  }
};
