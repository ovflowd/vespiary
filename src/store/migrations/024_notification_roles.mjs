/** @import { Queryable } from '../types.d.ts' */

export const id = '024_notification_roles';
export const sqlite =
  'ALTER TABLE web_chat_messages ADD COLUMN required_roles TEXT;';
export const postgres = sqlite;

/**
 * Pin plaintext legacy names under the migration lock. Leave ambiguous rows
 * untouched for quarantine by the drain, which has access to the master key.
 * @param {Queryable} db - Migration transaction
 */
export const backfill = async db => {
  const entries = await db.all(
    "SELECT key, value FROM kv WHERE namespace = 'messaging-outbox' AND value NOT LIKE 'sealed:%'"
  );

  const people = await db.all(
    'SELECT id, name, aliases, prefer_dm FROM people'
  );
  const directory = people.map(row => ({
    id: row.id,
    private: Boolean(row.prefer_dm),
    names: [
      row.name,
      ...(typeof row.aliases === 'string'
        ? JSON.parse(row.aliases)
        : row.aliases),
    ].map(name => name.trim().toLowerCase()),
  }));
  for (const row of entries) {
    const entry = decode(row.value);
    const message = entry?.message;
    if (
      message?.recipientIds ||
      !Array.isArray(message?.to) ||
      !Array.isArray(entry.done)
    ) {
      continue;
    }
    const selectors = /** @type {string[]} */ (message.to)
      .flatMap(name => String(name).split(','))
      .map(name => name.trim().toLowerCase());
    const matches = selectors.map(name =>
      directory.filter(person => person.names.includes(name))
    );
    if (
      matches.some(match => match.length !== 1) ||
      (!matches.length && message.dm)
    ) {
      continue;
    }
    const recipients = matches.flat();
    message.recipientIds = [...new Set(recipients.map(person => person.id))];
    message.ownerOnly = !selectors.length;
    if (
      ['question', 'approval'].includes(message.kind) &&
      (recipients.some(person => person.private) ||
        entry.done.some(
          /**
           * @param {string} key - Delivered target
           * @returns {boolean}
           * Whether the legacy key identifies a direct-message recipient.
           */ key => String(key).startsWith('dm:')
        ))
    ) {
      entry.done.push('private-copy');
    }
    await db.run(
      "UPDATE kv SET value = ? WHERE namespace = 'messaging-outbox' AND key = ? AND value = ?",
      [JSON.stringify(entry), row.key, row.value]
    );
  }
};

/**
 * @param {string} value - Legacy JSON, possibly damaged
 * @returns {ReturnType<typeof JSON.parse> | null}
 * The decoded legacy value, or null for malformed JSON.
 */
const decode = value => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
