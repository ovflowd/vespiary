import assert from 'node:assert/strict';
import { accessSync, constants } from 'node:fs';

import { commandFailure, runCommand } from '#core/process.mjs';
import {
  detectProcMode,
  probeSandbox,
  restrictWrites,
} from '#executor/sandbox-probe.mjs';

/**
 * Names why Bubblewrap cannot run here, so that its tests can be skipped.
 *
 * @import { TestContext } from 'node:test'
 * @returns {string | null}
 */

// On a read-only procfs, bwrap's mapping helper can outlive its parent
// holding the output pipes open until the command times out. For all other
// errors let bubblewrap itself decide whether it can create a namespace.
export const namespaceProblem = () => {
  try {
    accessSync('/proc/self/uid_map', constants.W_OK);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EROFS') {
      return 'Bubblewrap cannot set up a user namespace with read-only /proc/self/uid_map';
    }
  }
  return null;
};

/**
 * @returns {Promise<string | null>} Why reviews cannot be sandboxed here
 */
export async function reviewSandboxProblem() {
  const reason = namespaceProblem();
  if (reason) {
    return reason;
  }
  const probe = await probeSandbox(process.env);
  return probe.code === 0
    ? null
    : probe.stderr || 'Bubblewrap user namespace probe failed';
}

/**
 * @param {TestContext} t - The test needing real isolation
 * @returns {Promise<boolean>} Whether this machine can sandbox reviews
 */
export async function reviewSandbox(t) {
  const reason = await reviewSandboxProblem();
  if (reason) {
    assert.notEqual(process.env.VESPIARY_REQUIRE_REVIEW_SANDBOX, '1', reason);
    t.skip(reason);
  }
  return !reason;
}

/**
 * @param {TestContext} t - Test of a particular proc mount
 * @param {'mount'|'shared'} [mode] - How to provide /proc
 * @returns {Promise<boolean>} Whether bubblewrap can make that mount
 */
export async function supportsMode(t, mode) {
  const reason = namespaceProblem();
  if (reason) {
    t.skip(reason);
    return false;
  }
  let proc = mode;
  if (!proc) {
    proc = await detectProcMode(process.env);
  }
  const works = await runCommand('bwrap', restrictWrites([], ['true'], proc));
  if (works.code !== 0) {
    t.skip(`bubblewrap cannot do this here: ${commandFailure(works)}`);
    return false;
  }
  return true;
}
