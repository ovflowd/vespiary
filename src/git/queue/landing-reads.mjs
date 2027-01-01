import { isVespiaryError, notFound } from '#core/errors.mjs';

import { partsOf } from './approvals.mjs';
import { landingItem, landingWork } from './landing-decision.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Approval, Services, SettingsService } from '#services/types.d.ts' */

/** Read anything once, however often it is asked for.
 * @template {(...args: any[]) => unknown} T
 * @param {T} read - A read that depends on its arguments alone
 * @returns {T} The same read */
const once = read => {
  const answers = new Map();
  return /** @type {T} */ (
    (...args) => {
      const key = JSON.stringify(args);
      if (!answers.has(key)) {
        answers.set(key, read(...args));
      }
      return answers.get(key);
    }
  );
};

/** Nothing is written here, so whatever asks for a transaction needs none.
 * @template T
 * @param {() => Promise<T>} run - Reads
 * @returns {Promise<T>} What they give */
const transaction = run => run();

/** @param {Services} services - The services
 * @param {string[]} ids - The work that waits for an answer
 * @returns {Promise<Services['jobs']>} The same, with that work read already */
const jobsRead = async ({ jobs }, ids) => {
  const found = await jobs.list({ ids, limit: ids.length });
  const work = new Map(found.map(job => [job.id, job]));
  /** @type {Services['jobs']['get']} */
  const get = async id => {
    const job = work.get(id);
    if (!job && ids.includes(id)) {
      throw notFound(`job ${id} not found`);
    }
    return job ?? jobs.get(id);
  };
  return { ...jobs, get: once(get) };
};

/** @param {Services} services - The services
 * @returns {Pick<Services, 'kv' | 'settings'>} The same, each value read once */
const settingsRead = ({ kv, settings }) => {
  // `rulesFor` asks for the rules in a transaction, to miss no change.
  const rules = once(() => kv.transaction(() => settings.get('landing')));
  /** @type {(section: any) => Promise<any>} */
  const get = section =>
    section === 'landing' ? rules() : settings.get(section);
  return {
    kv: {
      ...kv,
      get: once(kv.get),
      keys: once(kv.keys),
      transaction,
    },
    settings: {
      ...settings,
      get: /** @type {SettingsService['get']} */ (get),
      ruleRevisions: once(settings.ruleRevisions),
    },
  };
};

/** @param {Services['projects']} projects - The project operations
 * @param {string[]} all - Every project
 * @returns {Promise<Services['projects']['orchestratorApprovals']>} The same,
 * with the switches of those read in one query */
const switchesRead = async (projects, all) => {
  const switches = await projects.orchestratorApprovals(all);
  return async ids => {
    if (!ids.every(id => switches.has(id))) {
      return projects.orchestratorApprovals(ids);
    }
    return new Map([...switches].filter(([id]) => ids.includes(id)));
  };
};

/** @param {Services} services - The services
 * @returns {Promise<Services['projects']>} The same, with every project read already */
const projectsRead = async ({ projects }) => {
  const all = await projects.list();
  const known = new Map(all.map(project => [project.id, project]));
  // One with broken settings is not listed. Looking it up says what is wrong.
  const orchestratorApprovals = await switchesRead(projects, [...known.keys()]);
  return {
    ...projects,
    orchestratorApprovals,
    get: once(async id => known.get(id) ?? projects.get(id)),
    find: once(async id => known.get(id) ?? projects.find(id)),
  };
};

/** The answers to everything that is asked about the landings of a list.
 * @param {ModuleContext} ctx - Daemon that reads once
 * @param {readonly Approval[]} landings - Pending landing decisions
 * @returns {Promise<Services['approvals']>} The approvals, with those read */
const answersRead = async (ctx, landings) => {
  const { approvals } = ctx.services;
  /** @type {Set<string>} */
  const ids = new Set();
  for (const approval of landings) {
    try {
      const work = await landingWork(ctx, approval);
      const parts = work ? partsOf(work.lane, work.entry) : [];
      for (const { id } of parts) {
        ids.add(id);
      }
    } catch (error) {
      // It is judged again where it is shown, which says why it cannot be.
      if (!isVespiaryError(error)) {
        throw error;
      }
    }
  }
  /** @type {Approval[]} */
  let answers;
  try {
    answers = await approvals.answersTo([...ids]);
  } catch {
    // Read for each landing alone, an answer that cannot be read keeps only the
    // landing it is about from being judged.
    return approvals;
  }
  /** @type {typeof approvals.answersTo} */
  const answersTo = async parts =>
    parts.every(id => ids.has(id))
      ? answers.filter(({ jobId }) => parts.includes(String(jobId)))
      : approvals.answersTo(parts);
  return { ...approvals, answersTo };
};

/** What judging the landings of a list takes, read once for all of them. The
 * functions that judge one ask the services, so they work on this as they do
 * on the store when somebody answers. Only for showing that list: an answer has
 * to read everything again.
 * @param {ModuleContext} ctx - Daemon
 * @param {readonly Approval[]} approvals - Pending approvals to show
 * @returns {Promise<ModuleContext>} The daemon to judge their landings with */
export const landingReads = async (ctx, approvals) => {
  const landings = approvals.filter(landingItem);
  if (!landings.length) {
    return ctx;
  }
  const { services } = ctx;
  const { people, tokens, webSessions } = services;
  const ids = new Set(landings.map(item => String(landingItem(item))));
  const jobs = await jobsRead(services, [...ids]);
  const projects = await projectsRead(services);
  const reads = {
    ...ctx,
    services: {
      ...services,
      ...settingsRead(services),
      jobs,
      people: { ...people, list: once(people.list) },
      tokens: { ...tokens, converted: once(tokens.converted) },
      projects,
      webSessions: {
        ...webSessions,
        listCredentials: once(webSessions.listCredentials),
        listInvites: once(webSessions.listInvites),
      },
    },
  };
  reads.services.approvals = await answersRead(reads, landings);
  return reads;
};
