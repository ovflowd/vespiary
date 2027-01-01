import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict, unavailable } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { shellJoin } from '#core/shell.mjs';

import {
  ARCH_POSTGRES_DATA,
  LOCAL_DATABASE,
  LOCAL_SOCKET_DIR,
  MIN_POSTGRES_MAJOR,
  POSTGRES_STEP_MS,
} from './constants.mjs';

/**
 * @import {
 *   DatabaseState,
 *   LinuxFamily,
 *   ServerState,
 *   SetupStep,
 * } from './postgres-types.d.ts'
 */

/** Arch's documented ways to move its server: a drop-in, or an enabled unit. */
const ARCH_SET_UP = [
  '/etc/systemd/system/postgresql.service.d',
  '/etc/systemd/system/multi-user.target.wants/postgresql.service',
];

/** Debian's folders of clusters, `<major>/<name>`: their settings and data. */
const DEBIAN_CLUSTERS = ['/etc/postgresql', '/var/lib/postgresql'];

/** Where the server packages put the program, per family. */
const SERVER_PATHS = /** @type {const} */ ({
  debian: '/usr/lib/postgresql',
  arch: '/usr/bin/postgres',
});

/**
 * One statement as the server's own administrator.
 *
 * @param {string} sql - The statement
 * @param {string} [database] - Where it runs
 * @returns {string[]} The command
 */
const asPostgres = (sql, database = 'postgres') => [
  'runuser',
  '-u',
  'postgres',
  '--',
  'psql',
  '-X',
  // Never a password prompt, which would sit on the terminal.
  '-w',
  '-v',
  'ON_ERROR_STOP=1',
  '-d',
  database,
  '-Atc',
  sql,
];

/**
 * Runs one command of the setup.
 *
 * @param {string[]} argv - Program and arguments
 * @param {NodeJS.ProcessEnv} env - Root's environment
 * @returns {Promise<string>} What it printed
 */
export const runStep = async ([command = '', ...args], env) => {
  const result = await runCommand(command, args, {
    env: { ...minimalEnv(env), DEBIAN_FRONTEND: 'noninteractive' },
    cwd: '/',
    timeoutMs: POSTGRES_STEP_MS,
  });

  if (result.code !== 0) {
    throw unavailable(
      `${shellJoin([command, ...args])}: ${commandFailure(result)}`
    );
  }

  return result.stdout.trim();
};

/**
 * Whether the server's package is installed.
 *
 * @param {LinuxFamily} family - The distribution
 * @param {string} at - The root of the file system
 * @returns {Promise<boolean>} True with a server program
 */
const hasServer = async (family, at) => {
  if (family === 'arch') {
    const found = await pathExists(join(at, SERVER_PATHS.arch));

    return found;
  }

  const programs = join(at, SERVER_PATHS.debian);
  const versions = await readdir(programs).catch(() => []);

  for (const version of versions) {
    const found = await pathExists(join(programs, version, 'bin', 'postgres'));

    if (found) {
      return true;
    }
  }

  return false;
};

/**
 * Whether a path is there.
 *
 * @param {string} path - The path
 * @returns {Promise<boolean>} False only when it is certainly not there
 */
const mayExist = async path => {
  try {
    await stat(path);

    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT';
  }
};

/**
 * Whether somebody's server, or what is left of one, is on this machine: also
 * after its package was removed, or with its data somewhere else. Installing
 * over it would start it and change its settings.
 *
 * @param {LinuxFamily} family - The distribution
 * @param {string} at - The root of the file system
 * @returns {Promise<boolean>} True when there is
 */
const hasData = async (family, at) => {
  if (family === 'arch') {
    for (const path of [
      join(ARCH_POSTGRES_DATA, 'PG_VERSION'),
      ...ARCH_SET_UP,
    ]) {
      const found = await mayExist(join(at, path));

      if (found) {
        return true;
      }
    }

    return false;
  }

  for (const folder of DEBIAN_CLUSTERS) {
    const versions = await readdir(join(at, folder)).catch(() => []);

    for (const version of versions.filter(name => /^\d/.test(name))) {
      const clusters = await readdir(join(at, folder, version)).catch(() => []);

      if (clusters.length > 0) {
        return true;
      }
    }
  }

  return false;
};

/**
 * Whether the server's own administrator gets an answer.
 *
 * @param {NodeJS.ProcessEnv} env - Root's environment
 * @returns {Promise<boolean>} True when a server answers
 */
const serverAnswers = async env => {
  try {
    await runStep(asPostgres('SELECT 1'), env);

    return true;
  } catch {
    return false;
  }
};

/**
 * What is on this machine already.
 *
 * @param {LinuxFamily} family - The distribution
 * @param {{ root: boolean, env: NodeJS.ProcessEnv, at?: string }} options
 * - Whether the server can be asked, and the root of the file system
 * @returns {Promise<ServerState>} The server
 */
export const inspectServer = async (family, { root, env, at = '/' }) => {
  const installed = await hasServer(family, at);
  const data = await hasData(family, at);
  // Debian's package makes a cluster; Arch's makes nothing.
  let initialized = data || (installed && family === 'debian');
  let answering = initialized && !root;

  if (root) {
    // One that runs is somebody's, wherever its files are.
    answering = await serverAnswers(env);
    initialized ||= answering;
  }

  return { family, installed, initialized, answering };
};

/**
 * The steps that give this machine a server of Vespiary's making: none where
 * somebody set one up already, which is not ours to change.
 *
 * @param {ServerState} server - What is there
 * @returns {SetupStep[]} The steps
 */
export const serverSteps = server => {
  const { family, installed, initialized, answering } = server;

  if (initialized) {
    if (!answering) {
      throw conflict(
        'PostgreSQL, or the data of one, is on this machine and does not answer. It is not Vespiary’s to change: start it (systemctl start postgresql; install its package again first if it was removed), then run this again. Or keep SQLite'
      );
    }

    return [];
  }

  const install =
    family === 'debian'
      ? [
          ['apt-get', 'update'],
          ['apt-get', 'install', '-y', '--no-remove', 'postgresql'],
        ]
      : [
          ...(installed
            ? []
            : [['pacman', '-S', '--needed', '--noconfirm', 'postgresql']]),
          [
            'runuser',
            '-u',
            'postgres',
            '--',
            'initdb',
            '-D',
            ARCH_POSTGRES_DATA,
            '--auth-local=peer',
            '--auth-host=scram-sha-256',
            '--encoding=UTF8',
            '--locale=C.UTF-8',
          ],
        ];

  return [
    ...install,
    ['systemctl', 'enable', '--now', 'postgresql'],
    // Only of a server this installs: the socket is all Vespiary uses.
    asPostgres("ALTER SYSTEM SET listen_addresses = ''"),
    ['systemctl', 'restart', 'postgresql'],
  ].map(argv => ({ argv }));
};

/**
 * What the server has of Vespiary's role and database.
 *
 * @param {string} user - The daemon's user
 * @param {(argv: string[]) => Promise<string>} run - Runs one command
 * @returns {Promise<DatabaseState>} What is there
 */
export const readDatabase = async (user, run) => {
  const version = await run(asPostgres('SHOW server_version_num'));
  const trusted = await run(
    asPostgres(
      "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust'"
    )
  );
  const role = await run(
    asPostgres(
      `SELECT CASE WHEN rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) THEN 'strong' ELSE 'weak' END FROM pg_roles r WHERE rolname = '${user}'`
    )
  );
  const owner = await run(
    asPostgres(
      `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '${LOCAL_DATABASE}'`
    )
  );

  return {
    version: Math.trunc(Number(version) / 10_000),
    trusted: Number(trusted) > 0,
    role: role === '' ? null : /** @type {'weak'|'strong'} */ (role),
    owner: owner || null,
  };
};

/**
 * Refuses a server that Vespiary must not use, before anything is made there.
 *
 * @param {DatabaseState} state - What is there
 * @param {string} user - The daemon's user
 * @returns {void}
 */
export const assertUsable = ({ version, trusted, role, owner }, user) => {
  if (version < MIN_POSTGRES_MAJOR) {
    throw conflict(
      `this is PostgreSQL ${version}: Vespiary needs ${MIN_POSTGRES_MAJOR} or later`
    );
  }

  if (trusted) {
    throw conflict(
      'this PostgreSQL has "trust" lines in pg_hba.conf, which let any program log in without proof, jobs too. Vespiary does not edit that file: change it yourself, or use SQLite'
    );
  }

  if (role === 'strong') {
    throw conflict(
      `the PostgreSQL role ${user} may do more than own a database (superuser, CREATEDB or another role's rights). Vespiary does not change it: use another system user, or SQLite`
    );
  }

  if (owner && owner !== user) {
    throw conflict(
      `the database ${LOCAL_DATABASE} belongs to ${owner}: it is not this user's to use`
    );
  }
};

/**
 * The steps that give the daemon's user a role with nothing but its own
 * database.
 *
 * @param {string} user - The daemon's user, a name without quotes in it
 * @param {Pick<DatabaseState, 'role' | 'owner'>} [state] - What is there
 * @returns {SetupStep[]} The steps
 */
export const databaseSteps = (
  user,
  { role, owner } = { role: null, owner: null }
) =>
  [
    ...(role
      ? []
      : [
          asPostgres(
            `CREATE ROLE "${user}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`
          ),
        ]),
    ...(owner
      ? []
      : [
          asPostgres(
            `CREATE DATABASE ${LOCAL_DATABASE} OWNER "${user}" ENCODING 'UTF8' TEMPLATE template0`
          ),
        ]),
    asPostgres(`REVOKE ALL ON DATABASE ${LOCAL_DATABASE} FROM PUBLIC`),
    asPostgres(`ALTER SCHEMA public OWNER TO "${user}"`, LOCAL_DATABASE),
    asPostgres('REVOKE ALL ON SCHEMA public FROM PUBLIC', LOCAL_DATABASE),
  ].map(argv => ({ argv }));

/**
 * Logs in as the daemon's user, as the daemon will.
 *
 * @param {string} user - The daemon's user
 * @param {(argv: string[]) => Promise<string>} run - Runs one command
 * @returns {Promise<void>}
 */
export const assertLogin = async (user, run) => {
  try {
    await run([
      'runuser',
      '-u',
      user,
      '--',
      'psql',
      '-X',
      '-w',
      '-h',
      LOCAL_SOCKET_DIR,
      '-d',
      LOCAL_DATABASE,
      '-Atc',
      'SELECT 1',
    ]);
  } catch (error) {
    throw conflict(
      `the role and database are there, but the server does not let ${user} in by its system user ("peer" in pg_hba.conf, which Vespiary does not edit): ${/** @type {Error} */ (error).message}`
    );
  }
};
