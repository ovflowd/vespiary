import { join } from 'node:path';

import { signerGitConfig, writeSignProgram } from '#security/signer-setup.mjs';

import { DEFAULT_GIT_EMAIL, SIGN_PROGRAM } from './constants.mjs';
import { chmodNoFollow } from './files.mjs';

/**
 * @import {
 *   ExecutorRuntime,
 *   GitConfigPair,
 *   SigningSettings,
 * } from './types.d.ts'
 */

/**
 * A warning when commits are signed but authored as the default
 * `vespiary@localhost`: GitHub marks a signature unverified unless its email is
 * a verified one of the key's account, and rejects the push where the branch
 * needs verified signatures (GH013). The settings are per node, so a satellite
 * set up with only a token is where this bites.
 *
 * @param {{ gitUser: { email: string | null }, signing: { enabled: boolean } }}
 * executor - The `executor` settings section
 * @returns {string | null} The warning, or null when signing is off or the
 * email is set
 */
export const signingIdentityWarning = executor => {
  const email = executor.gitUser.email ?? DEFAULT_GIT_EMAIL;
  if (!executor.signing.enabled || email !== DEFAULT_GIT_EMAIL) {
    return null;
  }

  return (
    `commits are signed but authored as ${DEFAULT_GIT_EMAIL}, which no ` +
    'forge verifies, so a push that needs verified signatures is rejected; ' +
    'set executor.gitUser.email on this node to a verified email of the ' +
    "signing key's account"
  );
};

/**
 * Logs the signing identity warning, if any, when the executor starts. A
 * settings read that fails only skips the warning.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @returns {Promise<void>}
 */
export const warnSigningIdentity = async runtime => {
  try {
    const settings = await runtime.ctx.services.settings.get('executor');
    const warning = signingIdentityWarning(settings);
    if (warning) {
      runtime.log.warn(warning);
    }
  } catch (error) {
    runtime.log.warn({ err: error }, 'could not check the signing identity');
  }
};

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
