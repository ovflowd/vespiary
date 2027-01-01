import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';

import { Client } from 'pg';

import { othersOnTheWay } from '#core/owners.mjs';
import { shellJoin, CLI_ENTRY } from '#core/shell.mjs';

import {
  LOCAL_DATABASE,
  LOCAL_DATABASE_WAIT_MS,
  LOCAL_SOCKET_DIR,
  OS_RELEASE,
} from './constants.mjs';

/** @import { LinuxFamily } from './postgres-types.d.ts' */

/** A role nobody has. */
const NOBODY = 'vespiary_nobody';

/**
 * The store URL of the PostgreSQL on this machine: its socket, where the
 * system vouches for the user, so there is no password to keep.
 *
 * @param {string} [user] - The daemon's user, whose name the role has
 * @returns {string} The URL
 */
export const localStoreUrl = (user = userInfo().username) =>
  `postgres:///${LOCAL_DATABASE}?host=${LOCAL_SOCKET_DIR}&user=${encodeURIComponent(user)}`;

/**
 * Which of the distributions Vespiary sets PostgreSQL up on this is.
 *
 * @param {string} [file] - os-release
 * @returns {Promise<LinuxFamily | null>} The family, or null for another system
 */
export const linuxFamily = async (file = OS_RELEASE) => {
  let text;

  try {
    text = await readFile(file, 'utf8');
  } catch {
    return null;
  }

  const ids = new Set(
    [...text.matchAll(/^ID(?:_LIKE)?="?([^"\n]*)"?$/gm)].flatMap(match =>
      match[1].split(' ')
    )
  );

  if (ids.has('debian') || ids.has('ubuntu')) {
    return 'debian';
  }

  return ids.has('arch') ? 'arch' : null;
};

/**
 * The command that sets PostgreSQL up for a user, as a person types it. With
 * whole paths, since sudo often finds neither Node.js nor Vespiary. Where
 * somebody else than root can change one of the two, root must not run them:
 * the command then only lists the steps.
 *
 * @param {string} [user] - The daemon's user
 * @returns {Promise<{ command: string, lists: boolean }>} The command line,
 * and whether it only lists
 */
export const setupCommand = async (user = userInfo().username) => {
  const argv = [
    process.execPath,
    CLI_ENTRY,
    'install',
    'postgres',
    '--user',
    user,
  ];

  for (const path of [process.execPath, CLI_ENTRY]) {
    const theirs = await othersOnTheWay(path);

    if (theirs) {
      return { command: shellJoin([...argv, '--print']), lists: true };
    }
  }

  return { command: shellJoin(['sudo', ...argv]), lists: false };
};

/**
 * Runs one query on a connection of its own.
 *
 * @param {string} url - The database
 * @param {string} [sql] - The query
 * @returns {Promise<Record<string, any>>} The first row
 */
const ask = async (url, sql = 'SELECT 1') => {
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: LOCAL_DATABASE_WAIT_MS,
    query_timeout: LOCAL_DATABASE_WAIT_MS,
  });

  client.on('error', () => {});

  try {
    await client.connect();
    const { rows } = await client.query(sql);

    return rows[0];
  } finally {
    await client.end();
  }
};

/**
 * Whether the server lets a program in as this user without proof. One that
 * asks for it refuses before it looks the role up, so a role that does not
 * exist is enough to tell.
 *
 * @param {string} url - The database
 * @param {Record<string, string>} as - The user, and the host and database
 * where another
 * @returns {Promise<boolean>} True when the login is past the proof
 */
const letsIn = async (url, as) => {
  const other = new URL(url);
  other.password = '';
  const { database, ...params } = as;

  if (database) {
    other.pathname = `/${database}`;
  }

  for (const [name, value] of Object.entries(params)) {
    other.searchParams.set(name, value);
  }

  try {
    await ask(other.href);

    return true;
  } catch (error) {
    // Where the server looks the role up, after the proof.
    return (
      /** @type {{ routine?: string }} */ (error).routine ===
      'InitializeSessionUserId'
    );
  }
};

/**
 * Whether any program on the machine can log in as somebody else: over the
 * socket, or over the port of a server that listens on one.
 *
 * @param {string} url - The database
 * @param {boolean} listens - Whether the server has a TCP port
 * @returns {Promise<boolean>} True when one can
 */
const trusts = async (url, listens) => {
  /** @type {Record<string, string>[]} */
  const hosts = listens ? [{}, { host: '127.0.0.1' }, { host: '::1' }] : [{}];
  // Also into a database of its own name, which a `sameuser` line is for.
  const logins = [
    { user: 'postgres' },
    ...hosts.flatMap(host => [
      { user: NOBODY, ...host },
      { user: NOBODY, database: NOBODY, ...host },
    ]),
  ];

  for (const login of logins) {
    const open = await letsIn(url, login);

    if (open) {
      return true;
    }
  }

  return false;
};

/**
 * What keeps a new installation from taking a database on this machine: the
 * server must answer, ask who connects, and give a role that is nothing more
 * than the owner of its database.
 *
 * @param {string} url - The store URL
 * @returns {Promise<{ problem: string | null, used: boolean }>} What is wrong,
 * and whether an installation's data is in there already
 */
export const checkLocalDatabase = async url => {
  let role;
  let unproven = false;

  try {
    role = await ask(
      url,
      `SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication
         OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) AS strong,
       current_setting('listen_addresses') <> '' AS listens,
       current_setting('server_version_num')::int >= 160000 AS tells,
       to_regclass('public.schema_migrations') IS NOT NULL AS used
       FROM pg_roles r WHERE rolname = current_user`
    );

    // From PostgreSQL 16 on a session tells how its user was proven, and
    // nothing for a "trust" line, also one for this role or database only.
    if (role.tells) {
      const own = await ask(url, 'SELECT system_user AS proof');
      unproven = own.proof === null;
    }
  } catch (error) {
    const { message } = /** @type {Error} */ (error);

    return { problem: `PostgreSQL is not ready: ${message}`, used: false };
  }

  if (role.strong) {
    return {
      problem:
        'the PostgreSQL role of this user may do more than own its database, which Vespiary does not use: take another user, or SQLite',
      used: role.used,
    };
  }

  // With "peer" the server refuses anybody else's name. One that does not lets
  // every job in as Vespiary.
  const trusted = await trusts(url, role.listens);
  const open = unproven || trusted;

  return {
    problem: open
      ? 'this PostgreSQL lets any program on the machine log in as anybody ("trust" in pg_hba.conf): use SQLite, or change that first'
      : null,
    used: role.used,
  };
};
