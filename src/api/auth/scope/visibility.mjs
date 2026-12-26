import { forbidden, notFound } from '#core/errors.mjs';
import { readableProjects, seesProject } from '#services/read-scope.mjs';

import { issueKey, pageIssues } from '../page-issues.mjs';
import { rightsOf } from '../rights.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Job, Services } from '#services/types.d.ts' */
/** @import { Auth } from '../../types.d.ts' */

/**
 * Whether a caller's reads are limited to some projects: the dashboard
 * session of a person whose permissions name projects, as chat limits theirs.
 * Everyone else reads every project.
 *
 * @param {Auth | null} auth - The caller
 * @returns {boolean} True when they are
 */
export const isProjectLimited = auth =>
  auth?.via === 'web' &&
  auth.role !== 'admin' &&
  rightsOf(auth).projects !== null;

/**
 * The projects a caller may read about, by id, with the same helper chat
 * uses: null for every project.
 *
 * @param {Services} services - The projects
 * @param {Auth} auth - The caller
 * @returns {Promise<string[] | null>} The project ids, or null for all
 */
export const readScope = async (services, auth) => {
  if (!isProjectLimited(auth)) {
    return null;
  }

  return readableProjects(services.projects, {
    roles: auth.personRoles ?? [],
    permissions: auth.personPermissions ?? null,
  });
};

/**
 * A job the caller may read about. One out of its projects is answered as a
 * missing one, so its title and even its id are not confirmed.
 *
 * @param {Services} services - Jobs and projects
 * @param {Auth} auth - The caller
 * @param {string} id - The job id
 * @returns {Promise<Job>} The job
 * @throws {VespiaryError} `E_NOT_FOUND`
 */
export const visibleJob = async (services, auth, id) => {
  const job = await services.jobs.get(id);
  const scope = await readScope(services, auth);

  if (!seesProject(scope, job.projectId)) {
    throw notFound(`job ${id} not found`);
  }

  return job;
};

/**
 * Throws unless the caller may read about a job, as `visibleJob` does; a
 * caller that reads every project is not checked, so a route keeps answering
 * them as it did.
 *
 * @param {Services} services - Jobs and projects
 * @param {Auth} auth - The caller
 * @param {string} id - The job id
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_NOT_FOUND`
 */
export const assertSeesJob = async (services, auth, id) => {
  if (isProjectLimited(auth)) {
    await visibleJob(services, auth, id);
  }
};

/**
 * A project the caller may read about, by id or name; one out of its
 * projects is answered as a missing one.
 *
 * @param {Services} services - The projects
 * @param {Auth} auth - The caller
 * @param {string} idOrName - The project
 * @returns {Promise<Awaited<ReturnType<Services['projects']['get']>>>} The
 * project
 * @throws {VespiaryError} `E_NOT_FOUND`
 */
export const visibleProject = async (services, auth, idOrName) => {
  const project = await services.projects.get(idOrName);
  const scope = await readScope(services, auth);

  if (!seesProject(scope, project.id)) {
    throw notFound(`project ${idOrName} not found`);
  }

  return project;
};

/**
 * Resolve the list scope, including the visibility check for a named project.
 * @param {Services} services - Current access grants
 * @param {Auth} auth - Authenticated caller
 * @param {string | undefined} project - Optional project name or ID
 * @returns {Promise<string[] | null>} The accessible project IDs, or all projects
 */
export const listProjectScope = async (services, auth, project) => {
  const projectIds = await readScope(services, auth);

  if (project && projectIds) {
    await visibleProject(services, auth, project);
  }

  return projectIds;
};

/**
 * An approval the caller may read about: its job's project must be one of
 * the caller's, so one tied to no job is for those who read every project,
 * as only they may decide it. Any other is answered as a missing one.
 *
 * @param {Services} services - Approvals, jobs and projects
 * @param {Auth} auth - The caller
 * @param {string} ref - The approval's id or ref
 * @returns {Promise<Awaited<ReturnType<Services['approvals']['get']>>>} The
 * approval
 * @throws {VespiaryError} `E_NOT_FOUND`
 */
export const visibleApproval = async (services, auth, ref) => {
  const approval = await services.approvals.get(ref);
  const scope = await readScope(services, auth);

  if (scope === null) {
    return approval;
  }

  const project = await services.approvals.projectOf(approval);

  if (!seesProject(scope, project?.id ?? null)) {
    throw notFound(`approval ${ref} not found`);
  }

  return approval;
};

/**
 * The person whose requests alone a caller may read, or undefined for all of
 * them. Requests belong to no project and the orchestrator's replies may
 * mention any, so a caller limited to some projects reads its own only, as
 * in chat.
 *
 * @param {Auth} auth - The caller
 * @returns {string | undefined} The person id
 * @throws {VespiaryError} `E_FORBIDDEN` for a
 * limited session with no person, which cannot happen
 */
export const requestPosterOf = auth => {
  if (!isProjectLimited(auth)) {
    return undefined;
  }

  if (!auth.personId) {
    throw forbidden('this session belongs to no person');
  }

  return auth.personId;
};

/**
 * A request the caller may read: any, or a limited caller's own. Any other is
 * answered as a missing one.
 *
 * @param {Services} services - The requests
 * @param {Auth} auth - The caller
 * @param {string} id - The request id
 * @returns {Promise<Awaited<ReturnType<Services['requests']['get']>>>} The
 * request
 * @throws {VespiaryError} `E_NOT_FOUND`
 */
export const visibleRequest = async (services, auth, id) => {
  const scope = await readScope(services, auth);
  const request = await services.requests.get(id, scope);
  const poster = requestPosterOf(auth);

  if (poster !== undefined && request.personId !== poster) {
    throw notFound(`request ${id} not found`);
  }

  return request;
};

/**
 * Keeps the items of a list, such as an executor's running jobs, that are
 * jobs the caller may read about.
 *
 * @template {{ id: string }} T
 * @param {Services} services - Jobs and projects
 * @param {Auth} auth - The caller
 * @param {T[]} items - Items whose `id` is a job id
 * @returns {Promise<T[]>} Those it may read about
 */
export const visibleJobItems = async (services, auth, items) => {
  const scope = await readScope(services, auth);

  if (scope === null || items.length === 0) {
    return items;
  }

  const jobs = await services.jobs.list({
    ids: items.map(item => item.id),
    projectIds: scope,
    limit: items.length,
  });
  const seen = new Set(jobs.map(job => job.id));

  return items.filter(item => seen.has(item.id));
};

/**
 * Jobs as a caller may read them: a parent out of its projects is left out
 * (`parentId: null`), so its id is not told either.
 *
 * @template {Job} T
 * @param {Services} services - Jobs and projects
 * @param {Auth} auth - The caller
 * @param {T[]} jobs - The jobs
 * @returns {Promise<T[]>} The jobs
 */
export const withVisibleParents = async (services, auth, jobs) => {
  const scope = await readScope(services, auth);
  const parents = [
    ...new Set(jobs.flatMap(job => (job.parentId ? [job.parentId] : []))),
  ];

  const seen = [];
  if (scope !== null && parents.length) {
    const matching = await services.jobs.list({
      ids: parents,
      projectIds: scope,
      limit: parents.length,
    });
    seen.push(...matching);
  }
  const kept = new Set(seen.map(job => job.id));
  const issueScope =
    auth.role === 'orchestrator' || auth.role === 'agent' ? [] : scope;
  const fresh = await pageIssues(services, jobs, issueScope);
  return jobs.map(job => {
    const parentId =
      scope !== null && job.parentId && !kept.has(job.parentId)
        ? null
        : job.parentId;
    const links = job.links && {
      ...job.links,
      issues: job.links.issues.flatMap(saved => {
        const item = fresh.get(issueKey(saved));
        return item ? [{ ...item, authorized: saved.authorized === true }] : [];
      }),
    };
    return { ...job, links, parentId };
  });
};
