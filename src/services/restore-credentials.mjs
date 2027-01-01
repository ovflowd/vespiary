/**
 * A stored credential goes where the row that holds it says: to an API, a file
 * server, a signer. So a restore keeps those rows as the database in use has
 * them, with their secrets, and what only the backup has comes back without one.
 */
import { secretPaths } from '#config/settings.mjs';
import { shownAddress } from '#core/url.mjs';
import { asColumn, fromJson, toJson } from '#store/columns.mjs';

import { readSettings } from './restore-settings.mjs';
import { isSecretRef, refToId } from './secrets.mjs';

/** @import { Queryable, Row } from '#store/types.d.ts' */
/** @import { RunningState } from './restore-types.d.ts' */

/**
 * @typedef {object} Holder
 * @property {'accounts' | 'git_accounts' | 'git_profiles' | 'file_remotes' | 'runner_pools'} table
 * - A table whose rows use a stored credential
 * @property {string[]} back - The columns that a row only the backup has gets
 * again when its credential is kept
 * @property {string[][]} unique - Its columns that no two rows may share
 * @property {Row} off - What a row only the backup has is changed to
 * @property {string} what - What a person calls a row
 * @property {string[]} named - The columns that name one
 * @property {string[]} [sentTo] - The first of these says where a credential
 * that is entered again would go
 */

/** @type {readonly Holder[]} */
export const HOLDERS = [
  {
    table: 'accounts',
    unique: [['provider', 'label']],
    off: { secret_id: null, enabled: 0 },
    back: ['secret_id'],
    what: 'provider account',
    named: ['provider', 'label'],
  },
  {
    table: 'git_accounts',
    unique: [['label']],
    off: { secret_ref: null, is_default: 0, person_default: 0 },
    back: ['secret_ref'],
    what: 'Git account',
    named: ['label'],
    sentTo: ['api_url', 'host'],
  },
  {
    table: 'git_profiles',
    unique: [['name']],
    off: {
      secret_ref: null,
      signing: 'none',
      signer_socket: null,
      hosts: '[]',
      is_default: 0,
      person_default: 0,
    },
    back: ['secret_ref', 'signing', 'hosts'],
    what: 'Git profile',
    named: ['name'],
  },
  {
    table: 'file_remotes',
    unique: [['name']],
    off: { secret_ref: null },
    back: ['secret_ref'],
    what: 'file remote',
    named: ['name'],
    sentTo: ['host'],
  },
  {
    table: 'runner_pools',
    unique: [['name'], ['node_id', 'kind']],
    off: { secret_ref: null },
    back: ['secret_ref'],
    what: 'runner pool',
    named: ['name'],
  },
];

/**
 * The columns that name a row of another table, which Vespiary stores by id.
 *
 * @type {readonly [table: string, column: string, of: string][]}
 */
const REFERENCES = [
  ['git_mappings', 'account_id', 'git_accounts'],
  ['git_mappings', 'projects_account_id', 'git_accounts'],
  ['git_mappings', 'profile_id', 'git_profiles'],
  ['git_profiles', 'account_id', 'git_accounts'],
  ['projects', 'remote_id', 'file_remotes'],
];

/**
 * @param {Holder} holder - The table
 * @param {Row} row - A row of it
 * @returns {string} The row as a person knows it
 */
export const nameOf = ({ what, named, sentTo }, row) => {
  const name = `${what} ${named.map(key => row[key]).join('/')}`;
  const address = sentTo?.map(key => row[key]).find(Boolean);

  return address ? `${name} (${shownAddress(String(address))})` : name;
};

/**
 * Some lookups take an id or a name, so neither of a row may be the other one
 * of a row in use either.
 *
 * @param {Holder} holder - The table
 * @param {Row} row - A row of the backup
 * @param {Row[]} current - Its rows in use
 * @returns {boolean} Whether one in use comes back in its place: it is the
 * same row, or takes its name
 */
export const isTaken = ({ unique, named }, row, current) =>
  current.some(
    mine =>
      mine.id === row.id ||
      unique.some(columns => columns.every(key => mine[key] === row[key])) ||
      named.some(key => row[key] === mine.id || mine[key] === row.id)
  );

/**
 * @param {Queryable} db - The database in use now
 * @returns {Promise<Pick<RunningState, 'holders' | 'mappings'>>} Its rows that
 * use a credential, by table, and which of them each project uses
 */
export const readCredentials = async db => {
  /** @type {Record<string, Row[]>} */
  const holders = {};

  for (const { table } of HOLDERS) {
    holders[table] = await db.all(`SELECT * FROM ${table}`);
  }

  const mappings = await db.all('SELECT * FROM git_mappings');

  return { holders, mappings };
};

/**
 * @param {Queryable} db - The restored database
 * @param {string} table - Where it goes
 * @param {Row} row - A row as the database in use holds it
 * @returns {Promise<void>}
 */
export const insertRow = async (db, table, row) => {
  const names = Object.keys(row);
  await db.run(
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    names.map(name => asColumn(row[name]))
  );
};

/**
 * Puts every secret in use into the restored database, over one of the same id:
 * a row that stays names the credential it names now.
 *
 * @param {Queryable} db - The restored database
 * @param {Row[]} secrets - Those of the database in use
 * @returns {Promise<void>}
 */
const putSecrets = async (db, secrets) => {
  for (const row of secrets) {
    const names = Object.keys(row);
    // Not removed first: that would empty the rows that refer to it.
    await db.run(
      `INSERT INTO secrets (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
       ON CONFLICT (id) DO UPDATE SET ${names.map(name => `${name} = excluded.${name}`).join(', ')}`,
      names.map(name => asColumn(row[name]))
    );
  }
};

/**
 * @param {Queryable} db - The restored database
 * @param {Holder} holder - The table
 * @param {Row[]} current - Its rows in use
 * @returns {Promise<string[]>} The rows only the backup has that held a
 * credential
 */
const keepHolder = async (db, holder, current) => {
  const { table, off } = holder;
  const restored = await db.all(`SELECT * FROM ${table}`);
  /** @type {string[]} */
  const bare = [];

  for (const row of restored) {
    if (isTaken(holder, row, current)) {
      await db.run(`DELETE FROM ${table} WHERE id = ?`, [row.id]);
      continue;
    }

    const names = Object.keys(off);
    await db.run(
      `UPDATE ${table} SET ${names.map(key => `${key} = ?`).join(', ')} WHERE id = ?`,
      [...names.map(key => off[key]), row.id]
    );

    // A runner pool can name a stored Git account among its options instead.
    const { account, ...options } = fromJson(row.options, {});

    if (account) {
      await db.run(`UPDATE ${table} SET options = ? WHERE id = ?`, [
        toJson(options),
        row.id,
      ]);
    }

    if (row.secret_ref ?? row.secret_id ?? account) {
      bare.push(nameOf(holder, row));
    }
  }

  const people = await db.all('SELECT id FROM people');
  const known = new Set(people.map(person => person.id));
  const projects = await db.all('SELECT id FROM projects');
  const there = new Set(projects.map(project => project.id));

  for (const row of current) {
    // Who or what was added since is gone after the restore, and so is what is
    // theirs.
    if (
      (!row.person_id || known.has(row.person_id)) &&
      (!row.project_id || there.has(row.project_id))
    ) {
      await insertRow(db, table, row);
    }
  }

  return bare;
};

/**
 * Unsets what holds anything but an id. An account and a file remote are found
 * by their name too, so an edited backup would reach one in use by a value that
 * no check of ids sees.
 *
 * @param {Queryable} db - The restored database, with its rows that stay
 * @returns {Promise<void>}
 */
const unsetNames = async db => {
  for (const [table, column, of] of REFERENCES) {
    await db.run(
      `UPDATE ${table} SET ${column} = NULL WHERE ${column} NOT IN (SELECT id FROM ${of})`
    );
  }
};

/**
 * Keeps which account, profile and file remote each project uses. A project
 * must not reach a credential in use by a mapping that only the backup has.
 *
 * @param {Queryable} db - The restored database
 * @param {RunningState} current - What is in use
 * @returns {Promise<void>}
 */
const keepMappings = async (db, current) => {
  const held = new Set(
    Object.values(current.holders).flatMap(rows => rows.map(row => row.id))
  );
  const restored = await db.all('SELECT * FROM git_mappings');

  for (const row of restored) {
    if (
      current.projects.has(String(row.project_id)) ||
      held.has(row.account_id) ||
      held.has(row.projects_account_id) ||
      held.has(row.profile_id)
    ) {
      await db.run('DELETE FROM git_mappings WHERE project_id = ?', [
        row.project_id,
      ]);
    }
  }

  const projects = await db.all('SELECT id, remote_id FROM projects');
  const there = new Set(projects.map(row => row.id));

  // A file project names its remote itself.
  for (const { id, remote_id: remote } of projects) {
    if (!current.projects.has(String(id)) && held.has(remote)) {
      await db.run('UPDATE projects SET remote_id = NULL WHERE id = ?', [id]);
    }
  }

  for (const row of current.mappings) {
    if (there.has(row.project_id)) {
      await db.run('DELETE FROM git_mappings WHERE project_id = ?', [
        row.project_id,
      ]);
      await insertRow(db, 'git_mappings', row);
    }
  }
};

/**
 * @param {Queryable} db - The restored database, inside a transaction
 * @param {(RunningState & { secrets: Row[] }) | null} current - What is in use,
 * or null where nothing can tell
 * @returns {Promise<string[]>} What came back without its credential
 */
export const keepCredentials = async (db, current) => {
  await putSecrets(db, current?.secrets ?? []);
  const bare = [];

  for (const holder of HOLDERS) {
    const found = await keepHolder(
      db,
      holder,
      current?.holders[holder.table] ?? []
    );
    bare.push(...found);
  }

  await unsetNames(db);

  // The `gh` of a job is for a person to give again. What is in use keeps its.
  await db.run('UPDATE git_mappings SET tools = 0');

  if (current) {
    await keepMappings(db, current);
  }

  return bare;
};

/**
 * Removes every secret that the backup brings and nothing in use has: one that
 * was deleted since stays deleted. A setting that a person accepted keeps what
 * it names. Where a person was asked about the credentials, only their yes
 * keeps one, so that a setting this version cannot read keeps none.
 *
 * @param {Queryable} db - The restored database, with its final settings
 * @param {Row[]} current - The secrets of the database in use
 * @param {string[]} [accepted] - Those of the backup that somebody kept, where
 * they were asked
 * @returns {Promise<number>} How many did not come back
 */
export const pruneSecrets = async (db, current, accepted) => {
  const settings = await readSettings(db);
  const value = fromJson(settings.get('messaging')?.value, null);
  const named = secretPaths('messaging', value)
    .map(path => path.reduce((found, key) => found?.[key], value))
    .filter(ref => isSecretRef(ref))
    .map(ref => refToId(ref));
  const keep = new Set([...current.map(row => row.id), ...(accepted ?? named)]);
  const stored = await db.all('SELECT id FROM secrets');
  const gone = stored.filter(row => !keep.has(row.id));

  for (const { id } of gone) {
    await db.run('DELETE FROM secrets WHERE id = ?', [id]);
  }

  return gone.length;
};
