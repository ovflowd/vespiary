import { forbidden, notFound } from '#core/errors.mjs';
import { withoutSeen } from '#executor/check-report.mjs';
import { readableProjects, seesProject } from '#services/read-scope.mjs';

import { issueKey, pageIssues } from '../page-issues.mjs';
import { isPerson, principalOf, rightsOf } from '../rights.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { Job, Services } from '#services/types.d.ts' */
/** @import { Auth } from '../../types.d.ts' */

/**
 * Whether a caller's reads are limited to some projects: whoever acts as a
 * person whose permissions name projects, as chat limits theirs. Everyone else
 * reads every project.
 *
 * @param {Auth | null} auth - The caller
 * @returns {boolean} True when they are
 */
export const isProjectLimited = auth =>
  auth !== null &&
  isPerson(auth) &&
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

  return readableProjects(services.projects, principalOf(auth));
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
 * Whose private chats a caller may read: their own person's. An owner, a token
 * with full access and the CLI on the server read nobody else's; only the
 * orchestrator, which answers them, reads every one.
 *
 * @param {Auth} auth - The caller
 * @returns {string | null | undefined} Undefined for every one, the person id,
 * or null for a caller who is no person and so reads none
 */
export const dmReaderOf = auth =>
  auth.role === 'orchestrator' ? undefined : (auth.personId ?? null);

/**
 * Whose private chat requests a caller may know of, in counts, events and the
 * log, which hold none of their text: an owner too, as the team must see that
 * something waits.
 *
 * @param {Auth} auth - The caller
 * @returns {ReturnType<typeof dmReaderOf>} As `dmReaderOf`
 */
export const dmKnownBy = auth =>
  auth.role === 'admin' ? undefined : dmReaderOf(auth);

/**
 * Whether there is no private chat the caller may not read. An orchestrator's
 * console shows whatever it reads and writes, and a terminal cannot be cut.
 *
 * A chat that was closed before the conversation in the console began, and
 * stayed so, is not in it. An owner can still tell the orchestrator to read one
 * again, which only its instructions keep it from.
 *
 * @param {Services} services - The requests
 * @param {Auth} auth - The caller
 * @param {number} [since] - When that conversation began, none if unknown
 * @returns {Promise<boolean>} True when it may watch the console
 */
export const readsEveryChat = async (services, auth, since) => {
  const all = await services.requests.count({ activeSince: since });
  const readable = await services.requests.count({
    activeSince: since,
    dmReader: dmReaderOf(auth),
  });

  return readable === all;
};

/**
 * Whether a request is a private chat of somebody else than the reader.
 *
 * @param {{ chatKind?: string | null, personId?: string | null }} request
 * - The request
 * @param {ReturnType<typeof dmReaderOf>} reader - Whose chats the caller reads
 * @returns {boolean} True when the caller must not know of it
 */
export const isOthersDm = (request, reader) =>
  reader !== undefined &&
  request.chatKind === 'dm' &&
  request.personId !== reader;

/**
 * Throws for somebody else's private chat request, as for a missing one, before
 * a caller answers or changes it.
 *
 * @param {Services} services - The requests
 * @param {Auth} auth - The caller
 * @param {string} id - The request id
 * @returns {Promise<void>}
 * @throws {VespiaryError} `E_NOT_FOUND`
 */
export const assertSeesDm = async (services, auth, id) => {
  const reader = dmReaderOf(auth);

  if (reader === undefined) {
    return;
  }

  const request = await services.requests.get(id);

  if (isOthersDm(request, reader)) {
    throw notFound(`request ${id} not found`);
  }
};

/**
 * A request the caller may read: any but somebody else's private chat, or a
 * limited caller's own. Any other is answered as a missing one.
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

  if (
    isOthersDm(request, dmReaderOf(auth)) ||
    (poster !== undefined && request.personId !== poster)
  ) {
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
 * What a runner printed about its tests is for people. An agent that reads it
 * could take a failure for a known one and wave it through. So no token gets
 * it but one of a person, over REST and MCP alike.
 *
 * @template {{ metadata?: Record<string, any>, tests?: { seen?: boolean }[] }} T
 * @param {Auth | null} auth - The caller, or null for a program in any case
 * @param {T} item - A job, or how a check of a project does
 * @returns {T} It as the caller may read it
 */
export const withoutSeenTests = (auth, item) => {
  if (auth && isPerson(auth)) {
    return item;
  }
  const { metadata, tests } = item;
  return {
    ...item,
    ...(tests && { tests: tests.filter(test => !test.seen) }),
    ...(Array.isArray(metadata?.checkRuns) && {
      metadata: { ...metadata, checkRuns: withoutSeen(metadata.checkRuns) },
    }),
  };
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
    return withoutSeenTests(auth, { ...job, links, parentId });
  });
};
