import { forbidden, invalid } from '#core/errors.mjs';
import { ACTIVE_STATES } from '#services/constants.mjs';

import { resolveProject } from './grant.mjs';
import { keyTools, signGpg, signSsh } from './keys.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { HostDeps, SignRequest, SignResult } from './types.d.ts' */

/**
 * @typedef {object} SignDeps
 * @property {Pick<Services, 'git' | 'secrets' | 'jobs' | 'projects' | 'audit'>}
 * services - Jobs, profiles, keys and the audit log
 * @property {Partial<HostDeps>} [host] - Binaries, for tests
 */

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
  if (!profile || profile.signing !== wanted || !profile.secretRef) {
    throw invalid(
      `project ${project.name} has no git profile that signs with a ${wanted} key Vespiary holds`
    );
  }

  const privateKey = /** @type {string} */ (
    await deps.services.secrets.resolve(profile.secretRef)
  );
  const tools = keyTools(deps.host);
  /** @type {SignResult} */
  let result;
  if (format === 'ssh') {
    result = await signSsh(tools, {
      privateKey,
      publicKey: /** @type {string} */ (profile.publicKey),
      data,
    });
  } else {
    result = await signGpg(tools, {
      privateKey,
      keyId: /** @type {string} */ (profile.keyId),
      data,
    });
  }

  await deps.services.audit.record({
    actor: `job:${jobId}`,
    via: 'token',
    action: 'git.sign',
    target: profile.id,
    data: { format, bytes: data.length, projectId: project.id },
  });

  return result;
};
