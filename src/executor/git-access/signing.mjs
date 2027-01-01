import { join } from 'node:path';

import { conflict, hasErrorCode } from '#core/errors.mjs';
import { GIT_SIGN_PROGRAM } from '#git/constants.mjs';
import { writeGitSignProgram } from '#git/sign-client.mjs';
import { requestSignature } from '#security/signer.mjs';
import { leavesDrafts } from '#services/job-model.mjs';
import { isStoreAway } from '#store/errors.mjs';

import { signingConfig } from '../commit-signing.mjs';
import { chmodNoFollow } from '../files.mjs';
import { isSignedCandidate } from '../integration-job.mjs';
import { keepTrying } from '../settle.mjs';
import { keyBlob, signerKey } from '../sshsig.mjs';

/** @import { GitGrant } from '#git/types.d.ts' */
/** @import { ExecutorRuntime, GitConfigPair, SigningSettings, TrackedJob } from '../types.d.ts' */

/**
 * git config for commits signed with a key Vespiary holds: git runs
 * `vespiary git-sign`, which asks the daemon with the job's token.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {NonNullable<GitGrant['signing']>} signing - The grant's signing
 * @returns {Promise<GitConfigPair[]>} The config pairs
 */
const heldKeyConfig = async (runtime, signing) => {
  const dir = join(runtime.paths.home, 'bin');
  const program = await writeGitSignProgram({
    path: join(dir, GIT_SIGN_PROGRAM),
  });
  if (runtime.isolated) {
    await chmodNoFollow(dir, 0o710);
  }

  if (signing.kind === 'gpg') {
    return [
      ['gpg.format', 'openpgp'],
      ['gpg.program', program],
      ['user.signingkey', signing.keyId ?? ''],
      ['commit.gpgsign', 'true'],
      ['tag.gpgsign', 'true'],
    ];
  }

  return [
    ['gpg.format', 'ssh'],
    ['gpg.ssh.program', program],
    ['user.signingkey', `key::${signing.publicKey ?? ''}`],
    ['commit.gpgsign', 'true'],
    ['tag.gpgsign', 'true'],
  ];
};

/**
 * A merge queue candidate lands exactly as it was tested, so if the project
 * requires signatures, it needs the project's from the start. Unless this
 * node's signer holds that key, the daemon with the store signs, as it does for
 * a key Vespiary holds.
 *
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - Its grant
 * @param {SigningSettings} legacy - `executor.signing`
 * @returns {Promise<GitGrant>} The grant to commit with
 */
export const candidateGrant = async (item, grant, legacy) => {
  const { signing } = grant;
  if (signing?.kind !== 'signer' || !isSignedCandidate(item.state.job)) {
    return grant;
  }

  const actual = await signerKey(signing.socket ?? legacy.socket);
  return actual && actual === keyBlob(signing.publicKey)
    ? grant
    : { ...grant, signing: { ...signing, kind: 'ssh' } };
};

/**
 * Warns when this node's signer holds another key than the profile names: a
 * `signer` profile signs with whatever key the local signer has, so on a
 * satellite set up with its own key, commits would not verify against the
 * key the profile check found registered. Best effort: a signer that does not
 * answer fails the commit later with its own error.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} socket - The signer socket
 * @param {string | null} publicKey - The profile's public key
 * @returns {Promise<void>}
 */
const checkSignerKey = async (runtime, socket, publicKey) => {
  const expected = keyBlob(publicKey);
  if (!expected) {
    return;
  }

  const actual = await signerKey(socket);
  if (actual && actual !== expected) {
    runtime.ctx.log.warn(
      { socket },
      "this node's signer holds another key than the git profile names: its commits will not show as verified; install the profile's key in this node's signer"
    );
  }
};

/**
 * The signing config of a job: its profile's when the grant names one (none
 * when the profile does not sign), else the node's `executor.signing`.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {GitGrant} grant - The job's grant
 * @param {SigningSettings} legacy - `executor.signing`
 * @returns {Promise<GitConfigPair[] | null>} The config pairs, or null for
 * unsigned commits
 */
export const grantSigningConfig = async (runtime, grant, legacy) => {
  if (!grant.identity) {
    const config = await signingConfig(runtime, legacy);

    return config;
  }

  const { signing } = grant;
  if (!signing) {
    return null;
  }

  if (signing.kind === 'signer') {
    const socket = signing.socket ?? legacy.socket;
    await checkSignerKey(runtime, socket, signing.publicKey);
    const config = await signingConfig(runtime, {
      enabled: true,
      socket,
      publicKey: signing.publicKey,
    });

    return config;
  }

  const config = await heldKeyConfig(runtime, signing);

  return config;
};

/** Drafts stay unsigned, also when the user's own Git config signs. */
export const UNSIGNED = /** @type {GitConfigPair[]} */ ([
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
]);

/**
 * Whether Vespiary signs the commits of a job: its profile when the grant names
 * one, else the node's `executor.signing`.
 *
 * @param {GitGrant} grant - The job's grant
 * @param {SigningSettings} legacy - `executor.signing`
 * @returns {boolean} False when the profile or the settings do not sign
 */
export const vespiarySigns = ({ identity, signing }, legacy) => {
  if (!identity) {
    return legacy.enabled && legacy.publicKey !== null;
  }
  return Boolean(
    signing && (signing.kind !== 'signer' || signing.publicKey !== null)
  );
};

/**
 * The signing config of a read-write job's agent. Where Vespiary writes the
 * final commits, the agent's own are drafts and it gets nothing to sign with.
 * Elsewhere they are signed like the one the executor makes at the end.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - The job's grant
 * @param {SigningSettings} legacy - `executor.signing`
 * @returns {Promise<GitConfigPair[] | null>} The config, or null
 */
export const agentSigning = async (runtime, item, grant, legacy) => {
  if (item.state.job.mode !== 'rw') {
    return null;
  }
  if (leavesDrafts(item.state.job)) {
    return vespiarySigns(grant, legacy) ? UNSIGNED : null;
  }

  const config = await grantSigningConfig(runtime, grant, legacy);

  return config;
};

/**
 * Signs the final commits from this process, with the same key as
 * `grantSigningConfig`.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {GitGrant} grant - The job's grant
 * @param {SigningSettings} legacy - `executor.signing`
 * @returns {Promise<((data: Buffer) => Promise<string>) | null>} Makes a
 * signature, or null for unsigned commits
 */
export const commitSigner = async (runtime, item, grant, legacy) => {
  if (!vespiarySigns(grant, legacy)) {
    return null;
  }
  const { signing } = grant;
  const kind = signing?.kind === 'signer' ? undefined : signing?.kind;
  const socket = signing?.socket ?? legacy.socket;
  if (signing && !kind) {
    await checkSignerKey(runtime, socket, signing.publicKey);
  }
  return async data => {
    let signature = '';
    /**
     * Needs the signer, or for a key Vespiary holds the store: it reads the key
     * and writes the audit log.
     */
    const sign = async () => {
      if (!kind) {
        const answer = await requestSignature(socket, data);
        signature = answer.toString('utf8');
        return;
      }
      try {
        signature = await runtime.git.sign(item, kind, data);
      } catch (error) {
        // The program that signs is missing. No later try finds it.
        throw hasErrorCode(error, 'E_UNAVAILABLE') && !isStoreAway(error)
          ? conflict(/** @type {Error} */ (error).message, undefined, error)
          : error;
      }
    };
    await keepTrying(runtime, item, sign, { what: 'sign the final commits' });
    return signature;
  };
};
