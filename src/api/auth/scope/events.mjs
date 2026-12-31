import { seesProject } from '#services/read-scope.mjs';

import { EVENT_SCOPE_CACHE, REPLAY_PAGE } from '../../constants.mjs';
import { orNull } from './stream-access.mjs';
import { isOthersDm, readScope, requestPosterOf } from './visibility.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { HumanRequest, Services } from '#services/types.d.ts' */
/** @import { Auth } from '../../types.d.ts' */

/**
 * @typedef {object} EventView
 * @property {(event: VespiaryEvent) => Promise<VespiaryEvent | null>} filter
 * - The event as a caller may hear it, or null to leave it out
 * @property {(events: VespiaryEvent[]) => Promise<void>} load - Looks up with
 * a few queries what `filter` asks for these events, which it otherwise looks
 * up one by one. It decides nothing.
 */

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
 * A lookup that remembers its answers, up to `EVENT_SCOPE_CACHE` of them:
 * a job never moves to another project, nor an approval to another job or a
 * request to another person, so each is looked up once.
 *
 * @param {(keys: string[]) => Promise<Map<string, string | null>>} lookup - The
 * lookup, which leaves out what it does not find
 * @returns {{ of: (key: unknown) => Promise<string | null>, load: (keys: unknown[]) => Promise<void> }}
 * The remembering lookup, and one that looks up many keys at once beforehand
 */
const remembered = lookup => {
  /** @type {Map<string, string | null>} */
  const known = new Map();

  /**
   * Looks up the keys not remembered yet.
   *
   * @param {unknown[]} keys - The keys
   * @returns {Promise<Map<string, string | null>>} What was found for them
   */
  const find = async keys => {
    const missing = new Set(
      keys.filter(key => typeof key === 'string' && key && !known.has(key))
    );

    if (missing.size === 0) {
      return new Map();
    }

    const names = /** @type {string[]} */ ([...missing]);
    const found = await lookup(names);

    if (known.size + names.length > EVENT_SCOPE_CACHE) {
      known.clear();
    }

    for (const name of names) {
      known.set(name, found.get(name) ?? null);
    }

    return found;
  };

  return {
    /**
     * @param {unknown} key - The key
     * @returns {Promise<string | null>} Its answer
     */
    of: async key => {
      const name = /** @type {string} */ (key);

      if (known.has(name)) {
        return known.get(name) ?? null;
      }

      const found = await find([key]);

      return found.get(name) ?? null;
    },

    /**
     * @param {unknown[]} keys - The keys
     * @returns {Promise<void>}
     */
    load: async keys => {
      await find(keys);
    },
  };
};

/**
 * The requests of a list of ids that still exist. A list has a longest page,
 * and a private chat left out of it would be shown.
 *
 * @param {Services} services - The requests
 * @param {string[]} ids - Their ids
 * @returns {Promise<HumanRequest[]>} The requests
 */
const requestsOf = async (services, ids) => {
  const requests = [];

  for (let from = 0; from < ids.length; from += REPLAY_PAGE) {
    const page = await services.requests.list({
      ids: ids.slice(from, from + REPLAY_PAGE),
      limit: REPLAY_PAGE,
    });

    requests.push(...page);
  }

  return requests;
};

/**
 * The ids of the requests some events are about.
 *
 * @param {VespiaryEvent[]} events - The events
 * @returns {(string | null | undefined)[]} The ids
 */
const requestIds = events =>
  events
    .filter(event => event.subjectKind === 'request')
    .map(event => event.subjectId);

/**
 * A check of whether a request is somebody else's private chat, whose events
 * the caller must not hear of.
 *
 * @param {Services} services - The requests
 * @param {string | null | undefined} reader - Whose private chats it reads
 * @returns {{ hides: (id: unknown) => Promise<boolean>, load: (events: VespiaryEvent[]) => Promise<void> }}
 * The check, and what looks up the requests of many events at once beforehand
 */
export const othersDmCheck = (services, reader) => {
  const hidden = remembered(async ids => {
    const requests = await requestsOf(services, ids);
    const others = requests.filter(request => isOthersDm(request, reader));

    return new Map(others.map(({ id }) => [id, id]));
  });

  return {
    /**
     * @param {unknown} id - The request
     * @returns {Promise<boolean>} True for somebody else's private chat
     */
    hides: async id => {
      const found = await hidden.of(id);

      return found !== null;
    },

    /**
     * @param {VespiaryEvent[]} events - The events
     * @returns {Promise<void>}
     */
    load: events => hidden.load(requestIds(events)),
  };
};

/**
 * The jobs whose project has to be looked up to tell what of an event a caller
 * may hear: a job that was deleted since is found by the project it is named
 * with.
 *
 * @param {VespiaryEvent} event - The event
 * @returns {unknown[]} Their ids
 */
const jobsToLookUp = ({ type, subjectKind, subjectId, data }) => {
  if (type === 'job.updated') {
    const { jobIds, projectIds } = data;
    const named = Array.isArray(projectIds) ? projectIds : [];

    return Array.isArray(jobIds)
      ? jobIds.filter((_, index) => typeof named[index] !== 'string')
      : [];
  }

  if (type === 'queue.cleared') {
    return Array.isArray(data.ids) ? data.ids : [];
  }

  return subjectKind === 'job' ? [subjectId] : [];
};

/**
 * A check of whether an event's subject is one a limited caller may hear
 * of.
 *
 * @param {Services} services - Jobs, approvals and requests
 * @param {{ scope: readonly string[], poster: string | undefined }} caller
 * - Its projects, and the person whose requests it reads
 * @returns {{ seesJob: (jobId: unknown) => Promise<boolean>, seesSubject: (event: VespiaryEvent) => Promise<boolean>, load: (events: VespiaryEvent[]) => Promise<void> }}
 * The checks of a job and of an event's subject, and what looks up the jobs
 * and requests of many events at once beforehand
 */
const subjectChecks = (services, { scope, poster }) => {
  const projectOf = remembered(ids => services.jobs.projectsOf(ids));
  const projectOfApproval = remembered(async refs => {
    /** @type {Map<string, string | null>} */
    const projects = new Map();
    for (const ref of refs) {
      const approval = await orNull(services.approvals.get(ref));
      if (approval) {
        const project = await services.approvals.projectOf(approval);
        projects.set(ref, project?.id ?? null);
      }
    }
    return projects;
  });
  const posterOf = remembered(async ids => {
    const requests = await requestsOf(services, ids);

    return new Map(requests.map(({ id, personId }) => [id, personId]));
  });

  /**
   * Whether a job is one of the caller's projects'.
   *
   * @param {unknown} jobId - The job
   * @returns {Promise<boolean>} True when it is
   */
  const seesJob = async jobId => {
    const projectId = await projectOf.of(jobId);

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
        const projectId = await projectOfApproval.of(event.subjectId);

        return seesProject(scope, projectId);
      }

      case 'request': {
        const personId = await posterOf.of(event.subjectId);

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

  /**
   * Looks up the jobs and requests of many events at once.
   *
   * @param {VespiaryEvent[]} events - The events
   * @returns {Promise<void>}
   */
  const load = async events => {
    await projectOf.load(events.flatMap(jobsToLookUp));
    await posterOf.load(requestIds(events));
  };

  return { seesJob, seesSubject, load };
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
 * @returns {Promise<{ projects: readonly string[] } & EventView | null>} The
 * event as the caller may hear it, or null to leave it out
 */
export const eventScope = async (services, auth) => {
  const scope = await readScope(services, auth);

  if (scope === null) {
    return null;
  }

  const { seesJob, seesSubject, load } = subjectChecks(services, {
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

  return { projects: scope, filter, load };
};
