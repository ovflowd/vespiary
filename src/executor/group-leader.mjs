import { execFile, spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { readlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { signalGroup } from '#core/proc.mjs';
import { listProcesses } from '#core/process-tree.mjs';

import { REAP_POLL_MS } from './constants.mjs';

/** @import { ChildExit } from './types.d.ts' */

// Only the detached wrapper child owns this group. Its IPC channel is
// close-on-exec, so no agent descendant can keep the wrapper alive by proxy.
if (!process.send || process.pid <= 1) {
  throw new Error('expected a private wrapper channel');
}

/**
 * @returns {Promise<boolean>} Whether another live process shares our group.
 */
const hasMembers = async () => {
  // A detached leader's PID is its PGID. Compare both in the mount's
  // namespace, which can differ from the one used for signalling.
  const self = await readlink('/proc/self').catch(() => null);
  if (self) {
    const leader = Number(self);
    const processes = await listProcesses();
    return (
      !processes.some(p => p.pid === leader) ||
      processes.some(
        p =>
          p.pgrp === leader &&
          p.pid !== leader &&
          p.state !== 'Z' &&
          p.state !== 'X'
      )
    );
  }

  // On systems without proc, exclude the probe itself from our group.
  const probe = promisify(execFile)('/bin/ps', [
    '-A',
    '-o',
    'pid=,pgid=,stat=',
  ]);
  const { stdout } = await probe;
  return stdout
    .trim()
    .split('\n')
    .some(line => {
      const [pid, group, state] = line.trim().split(/\s+/);
      return (
        Number(group) === process.pid &&
        Number(pid) !== process.pid &&
        Number(pid) !== probe.child.pid &&
        !state?.startsWith('Z')
      );
    });
};

const release = Promise.withResolvers();
let cancelling = false;
let finished = false;

/**
 * Report status immediately, then keep escalation available until output drains.
 *
 * @param {ChildExit} result - How the command ended
 */
const finish = async result => {
  if (process.connected) {
    process.send?.(result, () => {});
  }
  // Drop our copies so only descendants can delay EOF.
  closeSync(1);
  closeSync(2);
  await release.promise;
  if (cancelling) {
    for (;;) {
      const running = await hasMembers().catch(() => true);
      if (!running) {
        break;
      }
      await delay(REAP_POLL_MS);
    }
  }
  finished = true;
  if (process.connected) {
    process.disconnect?.();
  }
};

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
  process.on('message', signal => {
    if (signal === 'release') {
      release.resolve(undefined);
    }
    if ((signal === 'SIGTERM' || signal === 'SIGKILL') && !finished) {
      cancelling = true;
      release.resolve(undefined);
      signalGroup(process.pid, signal);
    }
  });
  if (process.argv[2] === '--private-files') {
    process.umask(0o077);
  }
  const child = spawn(command, args, { env, stdio: 'inherit' });
  child.once('error', error => {
    void finish({ code: null, signal: null, spawnError: error.message });
  });
  child.once('exit', (code, signal) => {
    void finish({ code, signal, spawnError: null });
  });
});
