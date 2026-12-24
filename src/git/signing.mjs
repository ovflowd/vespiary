import { hash } from 'node:crypto';

import { forbidden, invalid } from '#core/errors.mjs';
import { isSignedCandidate } from '#executor/integration-job.mjs';
import { keyBlob, sshsigKey } from '#executor/sshsig.mjs';
import { requestSignature } from '#security/signer.mjs';
import { ACTIVE_STATES } from '#services/constants.mjs';
import { leavesDrafts } from '#services/job-model.mjs';

import { resolveProject } from './grant.mjs';
import { keyTools, signGpg, signSsh } from './keys.mjs';
import { lendSignature } from './lent-signature.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { GitProfileRecord, HostDeps, SignRequest, SignResult } from './types.d.ts' */

/**
 * @typedef {object} KeyDeps
 * @property {Pick<Services, 'git' | 'secrets' | 'projects' | 'audit' | 'settings'>}
 * services - Profiles, keys and the audit log
 * @property {Partial<HostDeps>} [host] - Binaries, for tests
 * @property {{ now: () => number }} [clock] - The clock the leases run on
 */
/** @typedef {KeyDeps & { services: Pick<Services, 'jobs'> }} SignDeps */

/**
 * Signs a merge queue candidate that a node with another key makes.
 *
 * @param {KeyDeps} deps - Services
 * @param {GitProfileRecord} profile - Signs through this node's signer
 * @param {Buffer} data - What to sign
 * @returns {Promise<SignResult>} The armored signature
 */
const signWithSigner = async ({ services }, profile, data) => {
  const { signing } = await services.settings.get('executor');
  const socket = profile.signerSocket ?? signing.socket;
  const signature = await requestSignature(socket, data);
  if (sshsigKey(signature) !== keyBlob(profile.publicKey)) {
    throw invalid(
      `the primary's signer holds another key than the git profile ${profile.name}. Install the profile's key in it`
    );
  }

  return { signature: signature.toString(), status: null };
};

/**
 * Signs with a key Vespiary holds.
 *
 * @param {KeyDeps} deps - Services and binaries
 * @param {GitProfileRecord} profile - An `ssh` or `gpg` profile
 * @param {Buffer} data - What to sign
 * @returns {Promise<SignResult>} The armored signature
 */
const signWithHeldKey = async (deps, profile, data) => {
  const { secretRef, signing, publicKey, keyId } = profile;
  const privateKey = /** @type {string} */ (
    await deps.services.secrets.resolve(/** @type {string} */ (secretRef))
  );
  const tools = keyTools(deps.host);
  return signing === 'ssh'
    ? signSsh(tools, {
        privateKey,
        publicKey: /** @type {string} */ (publicKey),
        data,
      })
    : signGpg(tools, {
        privateKey,
        keyId: /** @type {string} */ (keyId),
        data,
      });
};

/**
 * Signs a commit or tag payload for a job that makes its own commits, on a
 * satellite or since before the update. The key never leaves this process; the
 * job only gets the signature, as it would from the signer socket.
 *
 * A key that only this node's signer holds signs nothing a job sends. The one
 * exception is a merge queue candidate that another node builds: its commits
 * are checked against what the queue prepared, see {@link lendSignature}.
 *
 * @param {SignDeps} deps - Services and binaries
 * @param {{ jobId: string, leaseToken?: string } & SignRequest} request - The
 * job, what to sign and, for a candidate, the token of its lease
 * @returns {Promise<SignResult>} The armored signature (and gpg's status
 * lines)
 */
export const signForJob = async (deps, { jobId, format, data, leaseToken }) => {
  const { services } = deps;
  const job = await services.jobs.get(jobId);
  // Only a read-write job that still runs commits: a read-only one, or one
  // that has ended, has nothing to sign.
  const active = /** @type {readonly string[]} */ (ACTIVE_STATES);
  if (job.mode !== 'rw' || !active.includes(job.state)) {
    throw forbidden(`job ${jobId} is not a running read-write job`);
  }
  if (leavesDrafts(job)) {
    throw forbidden(`Vespiary signs the commits of job ${jobId} itself`);
  }

  const result = await signWithProfile(
    deps,
    {
      jobId,
      projectId: job.projectId,
      via: 'token',
      candidate: isSignedCandidate(job),
    },
    { format, data }
  );
  return result;
};

/**
 * Signs with the key of a project's profile, without asking whether the job
 * may have it: only for commits this process writes.
 *
 * @param {KeyDeps} deps - Services and binaries
 * @param {{ jobId: string, projectId: string, via: string, candidate?: boolean }} use
 * - What the audit log names, and whether the job makes a merge queue candidate
 * on a node with another key
 * @param {SignRequest} request - What to sign
 * @returns {Promise<SignResult>} The armored signature
 */
export const signWithProfile = async (
  deps,
  { jobId, projectId, via, candidate = false },
  { format, data }
) => {
  const project = await deps.services.projects.get(projectId);
  const { profile } = await resolveProject(deps.services, project);
  const wanted = format === 'ssh' ? 'ssh' : 'gpg';
  const lent = wanted === 'ssh' && profile?.signing === 'signer' && candidate;
  if (
    !profile ||
    (!lent && (profile.signing !== wanted || !profile.secretRef))
  ) {
    throw invalid(
      `project ${project.name} has no git profile that signs with a ${wanted} key Vespiary holds`
    );
  }

  /** @type {Record<string, unknown>} */
  const signed = { sha256: hash('sha256', data), jobId };
  /** @type {SignResult} */
  let result;
  if (lent) {
    const now = (deps.clock ?? Date).now();
    const request = { job, project, profile, leaseToken, data, now };
    const { signature, commit } = await lendSignature(services, request);
    Object.assign(signed, { commit, node: job.leaseNode });
    result = { signature, status: null };
  } else {
    result = await signWithHeldKey(deps, profile, data);
  }

  await services.audit.record({
    actor: `job:${jobId}`,
    via,
    action: 'git.sign',
    target: profile.id,
    data: { format, bytes: data.length, projectId: project.id, ...signed },
  });

  return result;
};
