import { seesProject } from '#services/read-scope.mjs';

import { EVENT_SCOPE_CACHE } from '../../constants.mjs';
import { orNull } from './stream-access.mjs';
import { isOthersDm, readScope, requestPosterOf } from './visibility.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { Auth } from '../../types.d.ts' */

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
 * A check of whether a request is somebody else's private chat, whose events
 * the caller must not hear of.
 *
 * @param {Services} services - The requests
 * @param {string | null | undefined} reader - Whose private chats it reads
 * @returns {(id: unknown) => Promise<boolean>} The check
 */
export const othersDmCheck = (services, reader) => {
  const hidden = remembered(async id => {
    const request = await orNull(services.requests.get(id));

    return request && isOthersDm(request, reader) ? id : null;
  });

  return async id => {
    const found = await hidden(id);

    return found !== null;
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
