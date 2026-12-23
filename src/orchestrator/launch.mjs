import { spawn } from 'node:child_process';
/**
 * Runs inside the tmux pane: `node launch.mjs <env-file> <command> [args...]`.
 * The provider's environment (credentials, the orchestrator token) travels in a
 * 0600 file that is deleted on read, so it never appears in a process command
 * line or in the tmux server's environment. The command gets exactly that
 * environment and the pane's terminal.
 */
import { readFile, unlink } from 'node:fs/promises';

import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { exitStatus, npmEnv } from '#core/process.mjs';

export const LAUNCHER_PATH = import.meta.filename;

/**
 * With an agent user, a tmux server that the daemon of an earlier release
 * started has a umask that lets the group write, which jobs are in. What a
 * session installs is for them to read and run only.
 */
const GROUP_WRITE = 0o020;

/** The signals the pane may send, passed on to the command. */
const FORWARDED_SIGNALS = /** @type {const} */ ([
  'SIGTERM',
  'SIGHUP',
  'SIGINT',
]);

/**
 * Reads the environment file and deletes it, whether or not it parses.
 *
 * @param {string} envFile - The file
 * @returns {Promise<Record<string, string>>} The environment
 */
const takeEnv = async envFile => {
  try {
    const text = await readFile(envFile, 'utf8');

    return JSON.parse(text);
  } finally {
    await unlink(envFile).catch(() => {});
  }
};

/**
 * Runs the command with the pane's terminal and passes the pane's signals on.
 *
 * @param {string} command - The program
 * @param {string[]} args - Its arguments
 * @param {Record<string, string>} env - Its whole environment
 * @returns {Promise<number>} Its exit code
 */
const run = (command, args, env) => {
  const child = spawn(command, args, { stdio: 'inherit', env: npmEnv(env) });

  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, () => {
      child.kill(signal);
    });
  }

  return exitStatus(child, error => {
    process.stderr.write(
      cliMissing(
        {
          code: null,
          errorCode: /** @type {NodeJS.ErrnoException} */ (error).code,
        },
        command,
        env
      )
        ? `${missingCliMessage(command)}\n`
        : `vespiary: cannot start ${command}: ${error.message}\n`
    );
  });
};

/**
 * The launcher's entry point.
 *
 * @param {string[]} argv - Arguments after the script path: the environment
 * file, the command and its arguments
 * @returns {Promise<number>} The exit code
 */
export const launch = async argv => {
  const [envFile, command, ...args] = argv;
  if (!envFile || !command) {
    process.stderr.write('usage: launch.mjs <env-file> <command> [args...]\n');

    return 2;
  }

  process.umask(process.umask() | GROUP_WRITE);
  const env = await takeEnv(envFile);

  return run(command, args, env);
};

if (import.meta.main) {
  process.exitCode = await launch(process.argv.slice(2));
}
