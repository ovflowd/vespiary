/** What the approved catalog gives a job: MCP servers and skills. */

import { isCauseJob, isCheckRun } from '#executor/integration-job.mjs';
import {
  perplexityCanUseTools,
  perplexityModel,
} from '#providers/perplexity/models.mjs';

import { readCatalog } from './index.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Job } from '../types.d.ts' */
/** @import { Catalog } from './index.mjs' */

/** @param {string} provider - Provider of the job
 * @param {string|null|undefined} model - Model it runs
 * @returns {boolean} Whether the model cannot call tools at all */
export const cannotCallTools = (provider, model) =>
  provider === 'perplexity' &&
  !perplexityCanUseTools(perplexityModel(model ?? null));

/** @param {Catalog|undefined} catalog - Declarations, with their approvals
 * @param {Pick<Job,'id'|'projectId'|'createdBy'|'mode'>} job - The job
 * @returns {{ servers: Catalog['servers'][string][], skills: Catalog['skills'][string][] }}
 * What is approved for it */
export function catalogFor(catalog, job) {
  // It reads a log that anybody may have written, so it gets no way to act.
  if (isCauseJob(job)) {
    return { servers: [], skills: [] };
  }
  const { id, projectId } = job;
  const servers = Object.values(catalog?.servers ?? {}).filter(
    ({ approved, server: s }) =>
      approved &&
      (s.jobs[id] ?? s.projects[projectId] ?? s.global) &&
      !(s.transport === 'stdio' && Object.keys(s.env).length)
  );
  const skills = Object.values(catalog?.skills ?? {}).filter(
    s => s.approved && (s.projects[projectId] ?? s.global)
  );
  return { servers, skills };
}

/** A queue's own steps without an agent, or without tools, miss nothing.
 * @param {Job} job - Leased job
 * @returns {boolean} Whether its agent would use tools and skills */
const takesCatalog = job =>
  !cannotCallTools(job.provider, job.model) &&
  !isCheckRun(job) &&
  !(
    job.createdBy === 'merge-queue' &&
    (job.metadata.hunkOnly === true || job.metadata.deterministic === true)
  );

/** The catalog is kept by the daemon and not sent to other nodes: say on the
 * job's page what its run goes without.
 * @param {ModuleContext} ctx - Primary
 * @param {Job} job - Job it leased to a satellite
 * @param {string} node - That node's name */
export async function noteMissing(ctx, job, node) {
  try {
    await recordMissing(ctx.services, job, node);
  } catch (error) {
    // Only a note: the job is out already.
    ctx.log.warn({ jobId: job.id, error }, 'could not note missing tools');
  }
}

/** @param {ModuleContext['services']} services - Primary
 * @param {Job} job - Job
 * @param {string} node - Node name */
async function recordMissing(services, job, node) {
  if (!takesCatalog(job)) {
    return;
  }
  const catalog = await readCatalog(services);
  const { servers, skills } = catalogFor(catalog, job);
  const names = [
    ...servers.map(({ server }) => server.name),
    ...skills.map(({ skill }) => skill.name),
  ];
  if (!names.length) {
    return;
  }
  await services.kv.set('catalog-jobs', job.id, {
    warnings: [
      `Node ${node} gets no tools or skills, so the job runs there without: ${names.join(', ')}.`,
    ],
    servers: [],
    skills: [],
  });
}
