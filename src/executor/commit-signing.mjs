import { join } from 'node:path';

import { signerGitConfig, writeSignProgram } from '#security/signer-setup.mjs';

import { SIGN_PROGRAM } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';

/**
 * @import {
 *   ExecutorRuntime,
 *   GitConfigPair,
 *   SigningSettings,
 * } from './types.d.ts'
 */

/**
 * git config for commits signed through the signer. The `gpg.ssh.program`
 * wrapper is (re)written each time so a moved socket or an upgraded install
 * takes effect. It lives where an isolated agent can run it too.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {SigningSettings} signing - The `executor.signing` settings
 * @returns {Promise<GitConfigPair[] | null>} The config pairs, or null when
 * signing is off
 */
export const signingConfig = async (runtime, signing) => {
  if (!signing.enabled || !signing.publicKey) {
    return null;
  }

  const dir = join(runtime.paths.home, 'bin');
  const program = await writeSignProgram({
    path: join(dir, SIGN_PROGRAM),
    socket: signing.socket,
  });
  if (runtime.isolated) {
    await chmodNoFollow(dir, 0o710);
  }

  return signerGitConfig({
    program,
    signingKey: `key::${signing.publicKey}`,
  });
};
