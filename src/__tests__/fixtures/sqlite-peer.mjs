import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PEER_ENTRY = join(import.meta.dirname, 'sqlite-peer-entry.mjs');
const CHURN_ENTRY = join(import.meta.dirname, 'sqlite-churn-entry.mjs');

/** How long another program may take on the database. */
const PEER_TIMEOUT_MS = 10_000;

/** How long a churning program may run before it is killed anyway. */
const CHURN_TIMEOUT_MS = 60_000;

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
 * Starts a program that opens and closes SQLite databases of its own in
 * `dir` in a loop, so POSIX locks on the host come and go while a test runs.
 *
 * @param {string} dir - Where its databases go
 * @param {number} index - Which of several it is, to name its databases
 * @returns {Promise<AsyncDisposable>} Stops it when disposed
 */
const startOneChurn = async (dir, index) => {
  const child = spawn(process.execPath, [CHURN_ENTRY, dir, String(index)], {
    env: { PATH: process.env.PATH ?? '' },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: CHURN_TIMEOUT_MS,
  });

  // Its first output, or its exit code if it ends before it gets that far.
  const [first] = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit'),
  ]);

  if (!Buffer.isBuffer(first)) {
    throw new Error(`the churning program exited with ${first}`);
  }

  return {
    async [Symbol.asyncDispose]() {
      const stopped = once(child, 'exit');

      child.kill();
      await stopped;
    },
  };
};

/**
 * Starts `count` programs that open and close SQLite databases of their own
 * in `dir` in a loop, so POSIX locks on the host come and go while a test
 * runs. Several, since the kernel keeps its list of locks per CPU and only
 * those listed before ours move our lines in `/proc/locks`.
 *
 * @param {string} dir - Where their databases go
 * @param {number} count - How many to start
 * @returns {Promise<AsyncDisposable>} Stops them all when disposed
 */
export const startSqliteChurn = async (dir, count) => {
  const stack = new AsyncDisposableStack();
  const starts = Array.from({ length: count }, (_, index) =>
    startOneChurn(dir, index)
  );
  const started = await Promise.allSettled(starts);

  for (const outcome of started) {
    if (outcome.status === 'fulfilled') {
      stack.use(outcome.value);
    }
  }

  const failed = started.find(outcome => outcome.status === 'rejected');

  if (failed) {
    await stack.disposeAsync();

    throw failed.reason;
  }

  return stack;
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
