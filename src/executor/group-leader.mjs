import { spawn } from 'node:child_process';

import { signalGroup } from './proc.mjs';

/** @import { ChildExit } from './types.d.ts' */

// Only the detached wrapper child owns this group. Its IPC channel is
// close-on-exec, so no agent descendant can keep the wrapper alive by proxy.
if (!process.send || process.pid <= 1) {
  throw new Error('expected a private wrapper channel');
}

/**
 * Passes the real command's status back before closing the channel.
 *
 * @param {ChildExit} result - How the command ended
 */
const finish = result => {
  if (process.connected) {
    process.send?.(result, () => {
      if (process.connected) {
        process.disconnect();
      }
    });
  }
};

let finished = false;
process.on('SIGTERM', () => {});
process.on('disconnect', () => {
  if (!finished) {
    signalGroup(process.pid, 'SIGKILL');
  }
});

process.once('message', message => {
  const { command, args, env } =
    /** @type {{command:string,args:string[],env:NodeJS.ProcessEnv}} */ (
      message
    );
  const child = spawn(command, args, { env, stdio: 'inherit' });
  child.once('error', error => {
    finished = true;
    finish({ code: null, signal: null, spawnError: error.message });
  });
  child.once('exit', (code, signal) => {
    finished = true;
    finish({ code, signal, spawnError: null });
  });
});
