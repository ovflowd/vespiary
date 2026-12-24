import { join } from 'node:path';

import { GIT_GRANTS_FEATURE } from '#cluster/constants.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { conflict, hasErrorCode } from '#core/errors.mjs';
import { GIT_SIGN_PROGRAM } from '#git/constants.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { writeGitSignProgram } from '#git/sign-client.mjs';
import { signWithProfile } from '#git/signing.mjs';
import { requestSignature } from '#security/signer.mjs';
import { leavesDrafts } from '#services/job-model.mjs';

import { localApiUrl } from './agent-access.mjs';
import { signingConfig } from './commit-signing.mjs';
import { chmodNoFollow } from './files.mjs';
import { isSignedCandidate } from './integration-job.mjs';
import { keepTrying } from './settle.mjs';
import { keyBlob, sshsigKey } from './sshsig.mjs';

export { keyBlob, sshsigKey } from './sshsig.mjs';

/** @import { GitModuleOptions } from '#git/host-deps.mjs' */
/** @import { GitGrant, GrantPurpose } from '#git/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   ExecutorRuntime,
 *   GitConfigPair,
 *   SigningSettings,
 *   TrackedJob,
 * } from './types.d.ts'
 */

/** A grant with nothing in it: the node's own git setup applies. */
const EMPTY_GRANT = Object.freeze({
  identity: null,
  signing: null,
  transport: null,
  tools: null,
  notes: [],
});

/** What the signer key check asks the local signer to sign. */
const SIGNER_PROBE = Buffer.from('vespiary signer key probe\n');

/** How long the token the executor's own commit signs with lives. */
const COMMIT_TOKEN_TTL_MS = 10 * MINUTE_MS;

/**
 * @typedef {object} GitGrants
 * @property {(item: TrackedJob, purpose: GrantPurpose) => Promise<GitGrant>}
 * grant - The job's grant from the store, or from the primary on a satellite
 * @property {(item: TrackedJob, kind: 'ssh' | 'gpg', data: Buffer) => Promise<string>}
 * sign - Signs a final commit with the key of the job's profile, on a node with
 * the store
 * @property {(item: TrackedJob) => Promise<void>} release - Revokes the
 * tokens minted for the job
 */

/**
 * Where the executor gets git grants: the store on standalone and member
 * nodes, the primary on a satellite, so a satellite commits and pushes with
 * the primary's accounts and profiles.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {GitModuleOptions} [hostOptions] - Host access, for tests
 * @returns {GitGrants} The grant source
 */
export const createGitGrants = (ctx, hostOptions = {}) => {
  const remote = getRemoteQueue(ctx);
  const log = ctx.log.child({ component: 'git' });
  /**
   * What the grant functions need on this node.
   *
   * @returns {import('#git/grant.mjs').GrantDeps} The dependencies
   */
  const deps = () => ({
    services: ctx.services,
    host: hostDeps(ctx, hostOptions),
    log,
  });

  return {
    /**
     * The job's grant.
     *
     * @param {TrackedJob} item - The job
     * @param {GrantPurpose} purpose - Cloning for the job, pushing, or only
     * committing
     * @returns {Promise<GitGrant>} The grant
     */
    async grant(item, purpose) {
      if (!remote) {
        const grant = await buildGrant(deps(), {
          jobId: item.id,
          projectId: item.state.job.projectId,
          purpose,
          mode: item.state.job.mode,
          baseRef: item.state.job.baseRef,
          job: item.state.job,
        });

        return grant;
      }

      // A primary older than git profiles has no grant route: the
      // satellite's own executor settings apply, as before. Any other
      // failure fails the job rather than commit with the wrong identity.
      if (remote.supports(GIT_GRANTS_FEATURE) === false) {
        return { ...EMPTY_GRANT, notes: [] };
      }

      const grant = await remote.gitGrant(item.id, item.token, purpose);

      return grant;
    },

    /**
     * Signs a final commit with the key Vespiary holds.
     *
     * @param {TrackedJob} item - The job
     * @param {'ssh' | 'gpg'} kind - The profile's kind of key
     * @param {Buffer} data - The commit
     * @returns {Promise<string>} The armored signature
     */
    async sign(item, kind, data) {
      const { signature } = await signWithProfile(
        deps(),
        {
          jobId: item.id,
          projectId: item.state.job.projectId,
          via: 'executor',
          candidate: isSignedCandidate(item.state.job),
        },
        { format: kind === 'gpg' ? 'openpgp' : 'ssh', data }
      );
      return signature;
    },

    /**
     * Revokes the tokens minted for the job.
     *
     * @param {TrackedJob} item - The job
     * @returns {Promise<void>}
     */
    async release(item) {
      if (remote) {
        if (remote.supports(GIT_GRANTS_FEATURE) !== false) {
          await remote.gitRelease(item.id, item.token);
        }

        return;
      }

      await releaseGrants(deps(), item.id);
    },
  };
};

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
 * The key this node's signer signs with.
 *
 * @param {string} socket - The signer socket
 * @returns {Promise<string | null>} The key blob, or null without an answer
 */
export const signerKey = async socket => {
  try {
    const signature = await requestSignature(socket, SIGNER_PROBE);

    return sshsigKey(signature);
  } catch {
    return null;
  }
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
        throw hasErrorCode(error, 'E_UNAVAILABLE')
          ? conflict(/** @type {Error} */ (error).message, undefined, error)
          : error;
      }
    };
    await keepTrying(runtime, item, sign, { what: 'sign the final commits' });
    return signature;
  };
};

/**
 * Keep CLI credentials out even for grants from older primaries.
 * @param {GitGrant} grant - The job's grant
 * @returns {{ identity: GitConfigPair[] }} The profile identity
 */
export const agentGit = grant => ({ identity: identityConfig(grant) });

/**
 * The identity config agents commit with, when the grant names a profile.
 *
 * @param {GitGrant} grant - The job's grant
 * @returns {GitConfigPair[]} `user.name` and `user.email`, or none
 */
const identityConfig = grant =>
  grant.identity
    ? [
        ['user.name', grant.identity.name],
        ['user.email', grant.identity.email],
      ]
    : [];

/** Nothing to revoke. */
const NO_ACCESS = Object.freeze({
  env: {},
  /**
   * Revokes nothing.
   *
   * @returns {Promise<void>}
   */
  revoke: async () => {},
});

/**
 * The API access the executor's own commit signs with, for a key Vespiary
 * holds: the job's agent token on a satellite, else a short-lived job token.
 * Only a job leased before 0.4 needs the latter, so it can go in a later
 * release.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {TrackedJob} item - The job
 * @param {boolean} needed - Whether the commit signs through the API at all
 * @returns {Promise<{ env: Record<string, string>, revoke: () => Promise<void> }>}
 * The environment the commit runs with, and how to revoke the token
 */
export const commitAccess = async (runtime, item, needed) => {
  const { agent } = item.state.job;
  if (!needed) {
    return NO_ACCESS;
  }

  if (agent) {
    return {
      env: {
        VESPIARY_URL: agent.mcpUrl.replace(/\/mcp\/?$/, ''),
        VESPIARY_TOKEN: agent.token,
        VESPIARY_LEASE: item.token,
      },
      revoke: NO_ACCESS.revoke,
    };
  }

  const url = await localApiUrl(runtime);
  if (!url) {
    return NO_ACCESS;
  }

  const { tokens } = runtime.ctx.services;
  const created = await tokens.create({
    label: `job ${item.id} commit`,
    role: 'agent',
    ttl: COMMIT_TOKEN_TTL_MS,
    scope: `job:${item.id}`,
  });

  return {
    env: {
      VESPIARY_URL: url,
      VESPIARY_TOKEN: created.token,
      VESPIARY_LEASE: item.token,
    },
    /**
     * Revokes the commit's token.
     *
     * @returns {Promise<void>}
     */
    revoke: async () => {
      await tokens.revoke(created.id);
    },
  };
};
