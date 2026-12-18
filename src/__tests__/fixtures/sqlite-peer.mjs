import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PEER_ENTRY = join(import.meta.dirname, 'sqlite-peer-entry.mjs');

/** How long another program may take on the database. */
const PEER_TIMEOUT_MS = 10_000;

/**
 * @typedef {object} PeerOutcome
 * @property {boolean} ok - Whether it did what it was asked
 * @property {Record<string, unknown>[]} [rows] - What a read returned
 * @property {string} [message] - Why it failed
 * @property {number} [errcode] - SQLite's code: 5 is SQLITE_BUSY
 */

/**
 * Opens a store's database from a process of its own, as another program
 * would: `write` starts a write transaction (refused at once when the
 * database is busy), `read` runs `sql`. The connection is closed before the
 * process ends, as a CLI's would be.
 *
 * @param {string} path - The database file
 * @param {'read' | 'write'} action - What to do
 * @param {string} [sql] - The query a read runs
 * @returns {Promise<PeerOutcome>} What happened
 */
export const runSqlitePeer = async (path, action, sql = '') => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [PEER_ENTRY, path, action, sql],
    { timeout: PEER_TIMEOUT_MS }
  );

  return JSON.parse(stdout);
};

/**
 * The sqlite3 command-line shell on PATH, which the upgrade runbooks used.
 *
 * @returns {Promise<string | null>} Its path, or null without one
 */
export const findSqliteShell = async () => {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, 'sqlite3');

    try {
      await access(candidate, constants.X_OK);

      return candidate;
    } catch {
      // Not in this folder.
    }
  }

  return null;
};

/**
 * Runs the sqlite3 shell on a database and returns what it printed.
 *
 * @param {string} shell - The sqlite3 binary
 * @param {string[]} args - Its arguments, the database among them
 * @returns {Promise<string>} Its standard output, trimmed
 */
export const runSqliteShell = async (shell, args) => {
  const { stdout } = await execFileAsync(shell, args, {
    timeout: PEER_TIMEOUT_MS,
  });

  return stdout.trim();
};
