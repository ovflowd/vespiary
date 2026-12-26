import { open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

import { which } from '#cli/system.mjs';

/** @typedef {{ command: string, args: string[] }} Command */

/** Keeps Node's debugger closed. Vespiary's own Node, 24.12 or later, knows it. */
export const NO_DEBUG_SIGNAL = '--disable-sigusr1';

/** The longest `#!` line Linux reads. */
const SHEBANG_MAX = 256;

/**
 * @param {string} file - Executable
 * @returns {Promise<string[]>} The interpreter and flags its first line names,
 * or none for a program
 */
const interpreter = async file => {
  await using handle = await open(file, 'r');
  const start = Buffer.alloc(SHEBANG_MAX);
  const { bytesRead } = await handle.read(start, 0, SHEBANG_MAX, 0);
  const [line] = start.toString('latin1', 0, bytesRead).split('\n');
  if (!line.startsWith('#!')) {
    return [];
  }

  const words = line.slice(2).trim().split(/\s+/);

  if (basename(words[0]) !== 'env') {
    return words;
  }

  return words.slice(words[1] === '-S' ? 2 : 1);
};

/**
 * Starts an agent CLI that runs on Node without Node's debug signal. The flag
 * goes on its own command line and not into `NODE_OPTIONS`: an older Node
 * refuses to start with an option there that it does not know, and the project
 * may use one. A CLI that brings its own Node stays as it is.
 *
 * @param {Command} invocation - The CLI
 * @param {NodeJS.ProcessEnv} env - What it runs with
 * @param {(command: Command) => Promise<{ code: number | null }>} run - Runs a
 * command where the CLI will run. A version manager can pick another Node in
 * each folder
 * @returns {Promise<Command>} The same program
 */
export const withoutDebugSignal = async (invocation, env, run) => {
  if (process.platform === 'win32') {
    return invocation;
  }

  try {
    const file = await which(invocation.command, env);
    if (!file || !isAbsolute(file)) {
      return invocation;
    }

    let node = file;
    let args = invocation.args;
    if (basename(file) !== 'node') {
      const [program = '', ...flags] = await interpreter(file);
      const found = await which(program, env);
      if (basename(program) !== 'node' || !found) {
        return invocation;
      }

      node = found;
      args = [...flags, file, ...args];
    }

    const { code } = await run({
      command: node,
      args: [NO_DEBUG_SIGNAL, '--version'],
    });

    return code === 0
      ? { command: node, args: [NO_DEBUG_SIGNAL, ...args] }
      : invocation;
  } catch {
    // Starting the CLI tells what is wrong with it.
    return invocation;
  }
};
