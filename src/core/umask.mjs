/**
 * With an agent user, jobs run in the daemon's group, and the daemon's umask
 * lets that group write: what it makes for jobs is theirs to change. The
 * programs it starts for itself get a umask without that. Jobs may read and run
 * what they make, and not change it.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

import { EXIT_CANNOT_START, EXIT_NOT_EXECUTABLE } from './constants.mjs';
import { pathExistsSync } from './file-entry.mjs';

/** @typedef {{ command: string, env: NodeJS.ProcessEnv, cwd?: string }} StartedProgram */
/** @typedef {{ code?: string | number | null, syscall?: string }} ExecFailure */

/** What the shell calls itself in its own errors. */
const STARTER = 'vespiary-start';

/**
 * The shell replaces itself, so the process id, signals and the exit code are
 * the program's own, and it reads neither the program nor its arguments.
 */
const START = 'umask go-w; exec "$@"';

let groupHasJobs = false;

/**
 * Tells this process that jobs are in its group. Called once, before it starts
 * a program. Its own umask stays, which what it makes for jobs needs.
 *
 * @returns {void}
 */
export const keepGroupOut = () => {
  groupHasJobs = process.platform !== 'win32';
};

/**
 * Whether jobs are in this process's group, for programs that a library starts.
 *
 * @returns {boolean} True after `keepGroupOut`
 */
export const isGroupKeptOut = () => groupHasJobs;

/**
 * A command line whose program leaves its group no write access to what it
 * makes.
 *
 * @param {string} command - The program
 * @param {string[]} args - Its arguments
 * @returns {[string, string[]]} The program and the arguments to start
 */
export const withoutGroupWrite = (command, args) => [
  '/bin/sh',
  ['-c', START, STARTER, command, ...args],
];

/**
 * The command line of a program that this process starts for itself. All that
 * the daemon starts goes through here, except for the wrapper of a job.
 *
 * @param {string} command - The program
 * @param {string[]} args - Its arguments
 * @returns {[string, string[]]} The same while the group has no jobs
 */
export const ownCommand = (command, args) =>
  groupHasJobs ? withoutGroupWrite(command, args) : [command, args];

/**
 * @param {string} path - A path
 * @returns {boolean} Whether this process may run a program there
 */
const isExecutable = path => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Why the system does not start a program. One that is there and executable
 * lacks its interpreter.
 *
 * @param {StartedProgram} program - What was to start, and where
 * @returns {string} The error code
 */
const refusal = ({ command, env, cwd = '.' }) => {
  const dirs = command.includes('/')
    ? ['']
    : (env.PATH ?? '/usr/bin:/bin').split(delimiter);
  const found = dirs
    .map(dir => resolve(cwd, dir, command))
    .filter(path => pathExistsSync(path));

  return found.length > 0 && !found.some(isExecutable) ? 'EACCES' : 'ENOENT';
};

/**
 * The error of a program of `ownCommand` that did not start, as Node.js reports
 * it for one without a shell. Shells differ in the exit code they give.
 *
 * @param {ExecFailure | null} failure - What `execFile` reported
 * @param {string} stderr - What was printed
 * @param {StartedProgram} program - What was to start, and where
 * @returns {(Error & { code: string }) | null} Null for a program that ran
 */
export const startError = (failure, stderr, program) => {
  const said = stderr.trimEnd().split('\n').at(-1);
  let code;
  if (failure?.syscall?.startsWith('spawn')) {
    code = String(failure.code);
  } else if (
    (failure?.code === EXIT_CANNOT_START ||
      failure?.code === EXIT_NOT_EXECUTABLE) &&
    said?.startsWith(STARTER)
  ) {
    code = refusal(program);
  } else {
    return null;
  }

  return Object.assign(new Error(`spawn ${program.command} ${code}`), { code });
};
