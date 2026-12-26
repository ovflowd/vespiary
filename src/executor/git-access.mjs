import { join } from 'node:path';

import { GIT_GRANTS_FEATURE } from '#cluster/constants.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { GIT_SIGN_PROGRAM } from '#git/constants.mjs';
import { buildGrant, releaseGrants } from '#git/grant.mjs';
import { hostDeps } from '#git/host-deps.mjs';
import { writeGitSignProgram } from '#git/sign-client.mjs';
import { requestSignature } from '#security/signer.mjs';

import { localApiUrl } from './agent-access.mjs';
import { signingConfig } from './commit-signing.mjs';
import { chmodNoFollow } from './files.mjs';
import { isSignedCandidate } from './integration-job.mjs';

/** @import {GrantDeps} from '#git/grant.mjs' */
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

/** The magic an SSH signature blob starts with. */
const SSHSIG_MAGIC = 'SSHSIG';

/** How long the token the executor's own commit signs with lives. */
const COMMIT_TOKEN_TTL_MS = 10 * MINUTE_MS;

/**
 * @typedef {object} GitGrants
 * @property {(item: TrackedJob, purpose: GrantPurpose) => Promise<GitGrant>}
 * grant - The job's grant from the store, or from the primary on a satellite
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
   * @returns {GrantDeps} The dependencies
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
 * The public key an SSH signature (SSHSIG) was made with, as the base64 blob
 * an `ssh-ed25519 AAAA…` line carries.
 *
 * @param {Buffer | string} armored - The armored signature
 * @returns {string | null} The key blob, or null for anything else
 */
export const sshsigKey = armored => {
  const body = String(armored)
    .replaceAll(/-----[A-Z ]+-----/g, '')
    .replaceAll(/\s+/g, '');
  const raw = Buffer.from(body, 'base64');
  // "SSHSIG", a uint32 version, then the public key as a length-prefixed
  // string.
  const keyStart = SSHSIG_MAGIC.length + 8;
  if (
    raw.length < keyStart ||
    raw.subarray(0, SSHSIG_MAGIC.length).toString('latin1') !== SSHSIG_MAGIC
  ) {
    return null;
  }

  const length = raw.readUInt32BE(SSHSIG_MAGIC.length + 4);
  if (raw.length < keyStart + length) {
    return null;
  }

  return raw.subarray(keyStart, keyStart + length).toString('base64');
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
 * The key of a public key line, as {@link sshsigKey} finds it in a signature.
 *
 * @param {string | null} publicKey - The profile's public key
 * @returns {string | undefined} The key blob
 */
export const keyBlob = publicKey => publicKey?.trim().split(/\s+/)[1];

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
 * The token of the lease goes with it, because the signer of another node
 * signs a candidate only for the node that holds the job.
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
