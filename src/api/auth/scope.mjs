import { isDeepStrictEqual } from 'node:util';

import { forbidden, hasErrorCode, notFound } from '#core/errors.mjs';
import { readableProjects, seesProject } from '#services/read-scope.mjs';

import {
  EVENT_SCOPE_CACHE,
  EVENT_SCOPE_EARLY_MS,
  EVENT_SCOPE_RECHECK_MS,
} from '../constants.mjs';
import { issueKey, pageIssues } from './page-issues.mjs';
import {
  authOfSession,
  authOfToken,
  isPerson,
  principalOf,
  rightsOf,
} from './rights.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Job, Services } from '#services/types.d.ts' */
/** @import { Auth } from '../types.d.ts' */

/**
 * What a caller whose reads are limited may hear of besides what is about
 * its projects' jobs, approvals, merge queues and source writes, its own
 * requests and the file remotes: the nodes and settings, which name no job, and
 * that some alerts ended. The alerts themselves, the board, the orchestrators
 * and chat may mention any project, so they stay out.
 */
const OPEN_EVENTS = new Set([
  'node.joined',
  'node.draining',
  'node.capabilities',
  'node.left',
  'leader.changed',
  'settings.changed',
  'alert.changed',
]);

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
 * What a read resolves to, or null when what it reads is gone.
 *
 * @template T
 * @param {Promise<T>} pending - The read
 * @returns {Promise<T | null>} Its value, or null for `E_NOT_FOUND`
 */
const orNull = async pending => {
  try {
    return await pending;
  } catch (error) {
    if (hasErrorCode(error, 'E_NOT_FOUND')) {
      return null;
    }

    throw error;
  }
};

/**
 * The project of a job, or null when there is no such job.
 *
 * @param {Services} services - The jobs
 * @param {unknown} jobId - The job
 * @returns {Promise<string | null>} Its project id
 */
const projectOfJob = async (services, jobId) => {
  if (typeof jobId !== 'string' || !jobId) {
    return null;
  }

  const job = await orNull(services.jobs.get(jobId));

  return job?.projectId ?? null;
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

/**
 * A lookup that remembers its answers, up to `EVENT_SCOPE_CACHE` of them:
 * a job never moves to another project, nor an approval to another job or a
 * request to another person, so each is looked up once.
 *
 * @param {(key: string) => Promise<string | null>} lookup - The lookup
 * @returns {(key: unknown) => Promise<string | null>} The remembering lookup
 */
const remembered = lookup => {
  /** @type {Map<string, string | null>} */
  const known = new Map();

  return async key => {
    if (typeof key !== 'string' || !key) {
      return null;
    }

    if (!known.has(key)) {
      if (known.size >= EVENT_SCOPE_CACHE) {
        known.clear();
      }

      const found = await lookup(key);

      known.set(key, found);
    }

    return known.get(key) ?? null;
  };
};

/**
 * A check of whether an event's subject is one a limited caller may hear
 * of.
 *
 * @param {Services} services - Jobs, approvals and requests
 * @param {{ scope: readonly string[], poster: string | undefined }} caller
 * - Its projects, and the person whose requests it reads
 * @returns {{ seesJob: (jobId: unknown) => Promise<boolean>, seesSubject: (event: VespiaryEvent) => Promise<boolean> }}
 * The checks of a job and of an event's subject
 */
const subjectChecks = (services, { scope, poster }) => {
  const projectOf = remembered(jobId => projectOfJob(services, jobId));
  const projectOfApproval = remembered(async ref => {
    const approval = await orNull(services.approvals.get(ref));
    if (!approval) {
      return null;
    }
    const project = await services.approvals.projectOf(approval);
    return project?.id ?? null;
  });
  const posterOf = remembered(async id => {
    const request = await orNull(services.requests.get(id));

    return request?.personId ?? null;
  });

  /**
   * Whether a job is one of the caller's projects'.
   *
   * @param {unknown} jobId - The job
   * @returns {Promise<boolean>} True when it is
   */
  const seesJob = async jobId => {
    const projectId = await projectOf(jobId);

    return projectId !== null && seesProject(scope, projectId);
  };

  /**
   * Whether the caller may hear of an event's subject.
   *
   * @param {VespiaryEvent} event - The event
   * @returns {Promise<boolean>} True when it may
   */
  const seesSubject = async event => {
    switch (event.subjectKind) {
      case 'job': {
        return seesJob(event.subjectId);
      }

      case 'approval': {
        const projectId = await projectOfApproval(event.subjectId);

        return seesProject(scope, projectId);
      }

      case 'request': {
        const personId = await posterOf(event.subjectId);

        return personId !== null && personId === poster;
      }

      case 'project': {
        return (
          ['ci.updated', 'merge.updated'].includes(event.type) &&
          seesProject(scope, event.subjectId)
        );
      }

      case 'source-write': {
        return seesProject(scope, /** @type {any} */ (event.data.projectId));
      }

      case 'file-remote': {
        return event.type === 'source.updated';
      }

      default: {
        return OPEN_EVENTS.has(event.type);
      }
    }
  };

  return { seesJob, seesSubject };
};

/**
 * Whether two scopes name the same projects; null is every project.
 *
 * @param {readonly string[] | null} one - Project ids
 * @param {readonly string[] | null} other - Project ids
 * @returns {boolean} True when they do
 */
const sameScope = (one, other) =>
  one === null || other === null
    ? one === other
    : one.length === other.length && one.every(id => other.includes(id));

/**
 * The caller as they would be let in now, or null once their session or token
 * ended.
 *
 * @param {Services} services - Sessions and tokens
 * @param {Auth} auth - The caller as it was let in
 * @returns {Promise<Auth | null>} The caller now
 */
const callerNow = async (services, auth) => {
  if (auth.via === 'web') {
    const session = await services.webSessions.lookup(auth.sessionHash ?? '');

    return session && authOfSession(session);
  }

  const token = await services.tokens.lookup(auth.tokenId ?? '');

  return token && authOfToken(token);
};

/**
 * Whether a caller's access is still what it was: its session or token not
 * ended, and its person with the same role, rights and projects. The unix
 * socket always is.
 *
 * @param {Services} services - Sessions, tokens, people and projects
 * @param {Auth} auth - The caller as it was let in
 * @param {readonly string[] | null} scope - The projects it was given
 * @returns {Promise<boolean>} True while it is
 */
const accessUnchanged = async (services, auth, scope) => {
  if (auth.via === 'socket') {
    return true;
  }

  const now = await callerNow(services, auth);

  if (
    !now ||
    now.role !== auth.role ||
    (now.personId ?? null) !== (auth.personId ?? null)
  ) {
    return false;
  }

  // An owner may do everything, whatever else changes.
  if (
    now.role !== 'admin' &&
    !isDeepStrictEqual(rightsOf(now), rightsOf(auth))
  ) {
    return false;
  }

  const projects = await readScope(services, now);

  return sameScope(projects, scope);
};

/**
 * A check of whether a streaming caller may still read what it was let in
 * to: its session or token and its person's roles and permissions are read
 * again about every `EVENT_SCOPE_RECHECK_MS`, and it fails for good once
 * the session ends, the token is revoked, the person is removed, or what
 * they may do changes, by a group of theirs too. A stream calls it on a
 * timer, and before sending.
 *
 * @param {Services} services - Sessions, tokens, people and projects
 * @param {Auth} auth - The caller
 * @returns {Promise<() => Promise<boolean>>} The check
 */
export const accessHolds = async (services, auth) => {
  const scope = await readScope(services, auth);
  let checkedAt = Date.now();
  let holding = true;

  return async () => {
    const age = Date.now() - checkedAt;

    if (!holding || age < EVENT_SCOPE_RECHECK_MS - EVENT_SCOPE_EARLY_MS) {
      return holding;
    }

    checkedAt = Date.now();
    holding = await accessUnchanged(services, auth, scope);

    return holding;
  };
};

/**
 * Tells what of an event a caller limited to some projects may hear, from the
 * event's subject; null for a caller who hears everything. An event about
 * several jobs keeps those of the caller's projects, and is left out when
 * none is. A deleted job is found by the project its event names, as it can
 * no longer be looked up. An open stream also checks `accessHolds`, so it
 * ends once their permissions change.
 *
 * @param {Services} services - Jobs, approvals, requests, people and projects
 * @param {Auth} auth - The caller
 * @returns {Promise<{ projects: readonly string[], filter: (event: VespiaryEvent) => Promise<VespiaryEvent | null> } | null>}
 * The event as the caller may hear it, or null to leave it out
 */
export const eventScope = async (services, auth) => {
  const scope = await readScope(services, auth);

  if (scope === null) {
    return null;
  }

  const { seesJob, seesSubject } = subjectChecks(services, {
    scope,
    poster: requestPosterOf(auth),
  });

  /**
   * The ids of a list the caller may hear of, and their projects when the
   * event names them.
   *
   * @param {unknown} ids - Job ids
   * @param {unknown} [projects] - Their projects, in the same order
   * @returns {Promise<{ kept: string[], keptProjects: string[] }>} Those of
   * its projects
   */
  const seenIds = async (ids, projects) => {
    const named = Array.isArray(projects) ? projects : [];
    const kept = [];
    const keptProjects = [];

    for (const [index, id] of (Array.isArray(ids) ? ids : []).entries()) {
      const projectId = named[index];
      let seen;

      if (typeof projectId === 'string') {
        seen = seesProject(scope, projectId);
      } else {
        seen = await seesJob(id);
      }

      if (seen) {
        kept.push(id);
        keptProjects.push(projectId);
      }
    }

    return { kept, keptProjects };
  };

  /**
   * The event as the caller may hear it.
   *
   * @param {VespiaryEvent} event - The event
   * @returns {Promise<VespiaryEvent | null>} The event, or null to leave it
   * out
   */
  const filter = async event => {
    if (event.type === 'job.updated') {
      const { kept, keptProjects } = await seenIds(
        event.data.jobIds,
        event.data.projectIds
      );
      const deleted = 'deleted' in event.data ? { deleted: kept.length } : {};
      const projects =
        'projectIds' in event.data ? { projectIds: keptProjects } : {};

      return kept.length > 0
        ? {
            ...event,
            data: { ...event.data, jobIds: kept, ...projects, ...deleted },
          }
        : null;
    }

    if (event.type === 'queue.cleared') {
      const { kept } = await seenIds(event.data.ids);

      return kept.length > 0
        ? { ...event, data: { ...event.data, ids: kept, count: kept.length } }
        : null;
    }

    const seen = await seesSubject(event);

    return seen ? event : null;
  };

  return { projects: scope, filter };
};
