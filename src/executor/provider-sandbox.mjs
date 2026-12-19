import { unavailable } from '#core/errors.mjs';

import { sandboxedCommand } from './sandbox-probe.mjs';

/** @import {Invocation} from '#providers/types.d.ts' */

/**
 * Restrict writes to scratch and the explicitly writable roots. Acceptance
 * sessions also hide the daemon home, including its private admin socket.
 * @param {Invocation} run - Agent invocation
 * @param {string[]} roots - Private writable directories
 * @param {NodeJS.ProcessEnv} env - Executable search path
 * @param {string} [hidden] - Daemon home during acceptance
 */
export async function confinedCommand(run, roots, env, hidden) {
  if (process.platform === 'darwin') {
    const access = roots.map(r => `(subpath ${JSON.stringify(r)})`).join(' ');
    const mask = hidden
      ? `(deny file-read* (subpath ${JSON.stringify(hidden)}))`
      : '';
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* ${access} (literal "/dev/null"))${mask}`;
    return {
      command: '/usr/bin/sandbox-exec',
      args: ['-p', profile, run.command, ...run.args],
    };
  }
  if (process.platform !== 'linux') {
    throw unavailable(
      'Write confinement requires Linux Bubblewrap or macOS sandbox-exec'
    );
  }
  const boxed = await sandboxedCommand(roots, run, env);
  if (hidden) {
    boxed.args.splice(boxed.args.indexOf('--'), 0, '--tmpfs', hidden);
  }
  return boxed;
}

/**
 * @param {Invocation} run - Agent invocation
 * @param {NodeJS.ProcessEnv} env - Executable search path
 * @param {{needed:boolean,scratch:string,home?:string|null}} scope - Writable roots for providers without a sandbox
 */
export async function confineReadOnly(run, env, { needed, scratch, home }) {
  if (needed) {
    const command = await confinedCommand(
      run,
      home ? [scratch, home] : [scratch],
      env
    );
    Object.assign(run, command);
  }
}
