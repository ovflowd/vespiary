import { forbidden, invalid } from '#core/errors.mjs';
import { keyBlob, sshsigKey } from '#executor/git-access.mjs';
import { isSignedCandidate } from '#executor/integration-job.mjs';
import { requestSignature } from '#security/signer.mjs';
import { ACTIVE_STATES } from '#services/constants.mjs';

import { resolveProject } from './grant.mjs';
import { keyTools, signGpg, signSsh } from './keys.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { GitProfileRecord, HostDeps, SignRequest, SignResult } from './types.d.ts' */

/**
 * @typedef {object} SignDeps
 * @property {Pick<Services, 'git' | 'secrets' | 'jobs' | 'projects' | 'audit' | 'settings'>}
 * services - Jobs, profiles, keys and the audit log
 * @property {Partial<HostDeps>} [host] - Binaries, for tests
 */

/**
 * Signs a merge queue candidate that a node with another key makes.
 *
 * @param {SignDeps} deps - Services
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
 * @param {SignDeps} deps - Services and binaries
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
 * Signs a commit or tag payload for a job with the key of its project's
 * profile. The key never leaves this process; the job only gets the
 * signature, as it would from the signer socket.
 *
 * @param {SignDeps} deps - Services and binaries
 * @param {{ jobId: string } & SignRequest} request - The job and what to sign
 * @returns {Promise<SignResult>} The armored signature (and gpg's status
 * lines)
 */
export const signForJob = async (deps, { jobId, format, data }) => {
  const job = await deps.services.jobs.get(jobId);
  // Only a read-write job that still runs commits: a read-only one, or one
  // that has ended, has nothing to sign.
  const active = /** @type {readonly string[]} */ (ACTIVE_STATES);
  if (job.mode !== 'rw' || !active.includes(job.state)) {
    throw forbidden(`job ${jobId} is not a running read-write job`);
  }

  const project = await deps.services.projects.get(job.projectId);
  const { profile } = await resolveProject(deps.services, project);
  const wanted = format === 'ssh' ? 'ssh' : 'gpg';
  const lent =
    wanted === 'ssh' && profile?.signing === 'signer' && isSignedCandidate(job);
  if (
    !profile ||
    (!lent && (profile.signing !== wanted || !profile.secretRef))
  ) {
    throw invalid(
      `project ${project.name} has no git profile that signs with a ${wanted} key Vespiary holds`
    );
  }

  const sign = lent ? signWithSigner : signWithHeldKey;
  const result = await sign(deps, profile, data);

  await deps.services.audit.record({
    actor: `job:${jobId}`,
    via: 'token',
    action: 'git.sign',
    target: profile.id,
    data: { format, bytes: data.length, projectId: project.id },
  });

  return result;
};
