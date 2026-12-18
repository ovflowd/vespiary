import { spawnSync } from 'node:child_process';
import { readlink } from 'node:fs/promises';
import { after, before } from 'node:test';

/**
 * Keep fixture permissions predictable even under the agent service's 0007 mask.
 */
export function useFixtureUmask() {
  let previous = 0;
  before(() => {
    previous = process.umask(0o022);
  });
  after(() => {
    process.umask(previous);
  });
}

/**
 * @param {boolean} available - Whether the host supports this test
 * @param {string} reason - The missing prerequisite
 * @returns {false | string} The test's skip option
 */
export function skipUnless(available, reason) {
  if (!available && process.env.CI === 'true') {
    throw new Error(reason);
  }
  return available ? false : reason;
}

/** @returns {false | string} Whether to skip tests that generate signing keys */
export function requiresSshKeygen() {
  const probe = spawnSync('ssh-keygen', ['-?'], {
    env: { PATH: process.env.PATH },
    stdio: 'ignore',
    timeout: 5000,
  });
  return skipUnless(!probe.error, 'requires ssh-keygen');
}

/** @returns {Promise<false | string>} Whether /proc can identify job processes */
export async function requiresProc() {
  const self = await readlink('/proc/self').catch(() => null);
  return skipUnless(
    self === String(process.pid),
    'requires /proc to report PIDs in the current namespace'
  );
}
