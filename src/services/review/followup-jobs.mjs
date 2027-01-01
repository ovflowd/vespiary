import { DAY_MS } from '#core/constants.mjs';
import { conflict, notFound } from '#core/errors.mjs';
import { fromJson } from '#store/columns.mjs';
import { inProjects, whereClause } from '#store/sql.mjs';

import { createAuditService } from '../audit.mjs';
import { ACTIVE_STATES, FOLLOWUP_CLEAN_UPS } from '../constants.mjs';
import { getValue, setValue } from '../kv.mjs';
import { inheritContext } from '../queue/continuation.mjs';
import { markFollowupFix } from '../queue/followup-dependency.mjs';
import { lockJob } from '../queue/rows.mjs';
import { keepQuotedIssueWork } from '../tasks/words.mjs';
import { baseFor, workBases } from '../work-base.mjs';
import {
  allowedTests,
  countTestJob,
  learnedOf,
  repairJob,
  TESTS_AT_A_TIME,
  testKind,
} from './followup-learned.mjs';
import {
  closeness,
  continuation,
  continueFix,
  pendingFixes,
  takeItems,
} from './followup-match.mjs';
import { markFilers } from './followup-noticed.mjs';
import { jobPrompt, jobTitle } from './followup-prompt.mjs';
import {
  audiences,
  JOB_NOTICED,
  KEEPER,
  LEARNED,
  openCondition,
  quotable,
  severities,
} from './followup-rules.mjs';
import { activeSeries } from './state.mjs';

/**
 * @import {
 *   Actor,
 *   Job,
 *   Project,
 *   ProjectsService,
 *   QueueService,
 *   ServiceDeps,
 * } from '../types.d.ts'
 */
/** @import {Finding} from '#src/review/contract.mjs' */
/** @import {Targets} from './followup-match.mjs' */
/** @import {Followup,Scope} from './followups.mjs' */
/** @typedef {ServiceDeps & {projects:ProjectsService}} Deps */
/** @typedef {(input:Parameters<QueueService['enqueue']>[0],actor:Actor)=>Promise<Job>} Enqueue */
/** An agent gives `include`: it takes what a job noticed only if named there,
 * and no tests to repair.
 * @typedef {{note?:string,enqueue?:Enqueue,append?:boolean,include?:string[]}} JobOptions */

/** Follow-ups one clean-up job takes. */
export const BATCH = 20;

/** One choice of follow-ups for a job per project at a time: the second waits
 * here and then sees what the first one took. A lock of its own, as the row of
 * the project is locked after those of jobs, and the choice locks jobs. SQLite
 * runs one transaction at a time.
 * @param {ServiceDeps} deps - Transaction
 * @param {string} project - Project id */
async function lockChoice({ store }, project) {
  if (store.driver === 'postgres') {
    await store.get(
      "SELECT pg_advisory_xact_lock(hashtext('vespiary.followups:' || ?))",
      [project]
    );
  }
}

/** Without its marker a job would show a person's notes to the whole project.
 * @param {Deps} deps - Services
 * @param {Followup[]} items - Follow-ups for one job */
async function assertQuotable({ store }, items) {
  for (const item of items) {
    const row = await store.get(
      `SELECT 1 FROM review_followups f WHERE f.id=? AND ${quotable}`,
      [item.id]
    );
    if (!row) {
      throw conflict(
        'This private follow-up quotes work that was deleted, so Vespiary cannot tell whose notes it holds. Fix it yourself or dismiss it.'
      );
    }
  }
}

/** @param {Deps} deps - Services
 * @param {Followup[]} items - Open records of one project
 * @returns {Promise<Targets & {required:boolean}>}
 * Their project and known branches. Only a path project without a default
 * branch may go without: there is no branch such a job could go to wrongly. */
async function targetsOf(deps, items) {
  const project = await deps.projects.get(items[0].projectId);
  const bases = await workBases(
    deps,
    project,
    items.map(item => item.workId)
  );
  // A bug reported outside any job is about the code of the default branch.
  if (project.defaultBranch) {
    bases.set('', project.defaultBranch);
  }
  // Tests are repaired on the branch that showed them.
  if (items.every(testKind)) {
    bases.set('', learnedOf(items[0]).branch);
  }
  const required =
    project.sourceKind === 'git' || Boolean(project.defaultBranch);
  return { project, bases, required };
}

/** @param {Awaited<ReturnType<typeof targetsOf>>} targets - Known branches
 * @param {Followup[]} items - Follow-ups for one job
 * @returns {string|undefined} The base that is right for all records */
function sharedBase({ bases, required }, items) {
  const base = bases.get(items[0].workId);
  if (
    (required && !base && items[0].workId) ||
    items.some(item => bases.get(item.workId) !== base)
  ) {
    throw conflict('Select follow-ups from one known base branch');
  }
  return base && baseFor(base);
}

/** @param {Deps} deps - Services
 * @param {Followup[]} items - Open follow-ups
 * @param {Awaited<ReturnType<typeof targetsOf>>} targets - Where their work belongs
 * @param {{plan?:Awaited<ReturnType<typeof continueFix>>,prompt:string,actor:Actor|undefined}} request - A person's decision, or what to look for
 * @returns {ReturnType<typeof continueFix>} The job to reuse or continue */
async function routeFor(deps, items, targets, { plan, prompt, actor }) {
  if (plan) {
    return plan;
  }
  const route = await continueFix(deps, items, targets, { prompt, actor });
  return route;
}

/** Queue one job for open records and claim them, in the caller's transaction.
 * The job carries the same personal marker as the reviews it quotes.
 * @param {Deps} deps - Services
 * @param {Followup[]} items - Open follow-ups of one project
 * @param {Actor} actor - Who queues it
 * @param {JobOptions & {enqueue:Enqueue,plan?:Awaited<ReturnType<typeof continueFix>>}} options - Queue entry point, a person's decision, and whether a waiting job of theirs may take it
 * @returns {Promise<{ jobId: string, count: number }>} The queued job and how
 * many records it claimed. */
async function claim(
  deps,
  items,
  actor,
  { note, enqueue, append = false, plan }
) {
  const targets = await targetsOf(deps, items);
  const baseRef = sharedBase(targets, items);
  await assertQuotable(deps, items);
  const prompt = jobPrompt(items, note);
  const repair = repairJob(items, actor);
  const request = {
    // A repair of tests joins and continues no other fix.
    plan: repair ? {} : plan,
    prompt,
    actor: append ? actor : undefined,
  };
  const route = await routeFor(deps, items, targets, request);
  const { joined, deferFrom, ...source } = route;
  let job;
  if (joined) {
    job = { id: joined };
  } else {
    job = await enqueue(
      {
        project: items[0].projectId,
        title: jobTitle(items),
        prompt,
        // A continued fix takes its target from the job it continues.
        baseRef: source.parentId ? undefined : baseRef,
        ...source,
        mode: 'rw',
        ...repair,
        metadata: { followups: true, ...repair?.metadata },
      },
      actor
    );
    await markFollowupFix(deps, job.id, deferFrom);
  }
  await countTestJob(deps, items, actor);
  await markFilers(deps, job.id, items);
  await keepQuotedIssueWork(deps, job.id, items);
  await inheritContext(
    deps,
    job.id,
    new Set(
      items.flatMap(item =>
        item.privateContext ? [item.workId, item.reviewId] : []
      )
    )
  );
  await takeItems(deps, items, job.id);
  await createAuditService(deps).record({
    actor: actor.by,
    via: 'api',
    action: 'followup.queue',
    target: job.id,
    data: { ids: items.map(item => item.id) },
  });
  return { jobId: job.id, count: items.length };
}

/** @param {Deps} deps - Services
 * @param {Enqueue} enqueue - Queue
 * @param {(scope:Scope,id:string)=>Promise<Followup>} get - Scoped lookup
 * @returns {(scope: Scope, ids: string[], actor: Actor, options?: JobOptions)
 * => ReturnType<typeof claim>} Queues one job for selected follow-ups. */
export const makeQueueJob =
  (deps, enqueue, get) =>
  /** Queue one job for the follow-ups a person picked.
   * @param {Scope} scope - Authorized visibility
   * @param {string[]} ids - Selected records
   * @param {Actor} actor - Caller
   * @param {JobOptions} [options] - The person's decision
   * @returns {ReturnType<typeof claim>} The job claiming the selected records. */
  (scope, ids, actor, options = {}) =>
    deps.tx.run(async () => {
      const first = await get(scope, ids[0]);
      await lockChoice(deps, first.projectId);
      const items = [];
      for (const id of new Set(ids)) {
        const item = await get(scope, id);
        if (
          item.jobId ||
          item.dismissedAt ||
          item.issueUrl ||
          (items.length && items[0].projectId !== item.projectId)
        ) {
          throw conflict('Select open follow-ups from one project');
        }
        items.push(item);
      }
      return claim(deps, items, actor, {
        enqueue,
        append: !options.enqueue,
        ...options,
      });
    });

/** @param {Followup} item - Candidate
 * @returns {number} Position in the severity list, for sorting. */
const rank = item => severities.indexOf(item.finding.severity);

/** @param {Followup} a - Candidate
 * @param {Followup} b - Candidate
 * @returns {number} Which to try first */
const priority = (a, b) =>
  a.tries - b.tries || rank(a) - rank(b) || a.createdAt - b.createdAt;

/** @param {string[]} [named] - Records the caller asked for, which go first
 * @returns {(a: Followup, b: Followup) => number} Which to try first */
const inOrder =
  (named = []) =>
  (a, b) =>
    Number(named.includes(b.id)) - Number(named.includes(a.id)) ||
    priority(a, b);

/** Pick the most severe follow-up nobody tried yet and those closest to it.
 * Private ones get a job of their own, so its marker hides nothing else.
 * @param {Followup[]} items - Open follow-ups of one project
 * @param {Map<string,string>} [bases] - Known branches
 * @param {string[]} [named] - Records the caller asked for
 * @returns {Followup[]} One job's worth */
export function related(items, bases, named) {
  const ordered = items.toSorted(inOrder(named));
  const [first] = ordered;
  return ordered
    .filter(
      item =>
        item.privateContext === first.privateContext &&
        testKind(item) === testKind(first) &&
        bases?.get(item.workId) === bases?.get(first.workId)
    )
    .map(item => ({ item, near: closeness(first.finding, item.finding) }))
    .filter(({ near }) => near > 0)
    .toSorted((a, b) => b.near - a.near)
    .slice(0, testKind(first) ? TESTS_AT_A_TIME : BATCH)
    .map(({ item }) => item);
}

/** The project's clean-up job while it or its review still runs.
 * @param {ServiceDeps} deps - Job store
 * @param {string|undefined} id - Last clean-up job
 * @returns {Promise<string|null>} Its id, or null when another may start */
async function running({ store }, id) {
  const job = await store.get(
    'SELECT id, state, review_status FROM jobs WHERE id=?',
    [id ?? '']
  );
  return job &&
    (['queued', 'parked', ...ACTIVE_STATES].includes(job.state) ||
      activeSeries.includes(job.review_status))
    ? String(job.id)
    : null;
}

/** What a clean-up may take: nothing that waits for a person's decision or
 * that no job may quote. What a job noticed may come from a page it read, so
 * the daemon leaves it to somebody who can queue work.
 * @param {ServiceDeps} deps - Services
 * @param {string} [by] - Who queues it
 * @returns {string} SQL condition for records a clean-up may claim. */
const candidates = ({ store }, by) =>
  [
    audiences(store).agents,
    openCondition,
    quotable,
    by === KEEPER && `f.reason<>'${JOB_NOTICED}'`,
  ]
    .filter(Boolean)
    .join(' AND ');

/** What a job noticed may be worded by a page it read. A caller that gives
 * `include` takes it only by id, which `followups_list` shows with the whole
 * text. Such a caller is an agent, and Pause holds only the repairs of tests
 * that the daemon queues, so it takes none of those.
 * @param {Followup[]} items - Candidates
 * @param {string[]} [include] - Named ones, or nothing where a person asks
 * @returns {Followup[]} What the clean-up may claim */
function allowed(items, include) {
  if (!include) {
    return items;
  }
  const open = items.filter(item => item.rule !== LEARNED);
  const missing = include.filter(id => !open.some(item => item.id === id));
  if (missing.length) {
    throw conflict(`Not open for a clean-up: ${missing.join(', ')}`);
  }
  return open.filter(
    item => item.rule !== JOB_NOTICED || include.includes(item.id)
  );
}

/** @param {Deps} deps - Services
 * @returns {(scope: Scope, by?: string) => Promise<{ projectId: string,
 * project: string, open: number, jobId: string | null, due: boolean }[]>} Lists
 * the projects with something to clean up. */
const makeOverview =
  deps =>
  /** Projects agents have follow-ups in, with their running clean-up.
   * @param {Scope} scope - Authorized visibility
   * @param {string} [by] - Count only what they may take
   * @returns {Promise<{ projectId: string, project: string, open: number,
   * jobId: string | null, due: boolean }[]>} Open count, running job and due
   * state per project. */
  async (scope, by) => {
    const { where, params } = whereClause([
      inProjects('p.id', scope.projects),
      ['(open.total>0 OR k.value IS NOT NULL)'],
    ]);
    const rows = await deps.store.all(
      `SELECT p.id, p.name, open.total, k.value AS last FROM projects p
       LEFT JOIN (SELECT f.project_id, COUNT(*) AS total FROM review_followups f
         WHERE ${candidates(deps, by)} ${scope.private ? '' : 'AND f.private_context=0'} GROUP BY f.project_id
       ) open ON open.project_id=p.id
       LEFT JOIN kv k ON k.namespace='${FOLLOWUP_CLEAN_UPS}' AND k.key=p.id ${where} ORDER BY p.name`,
      params
    );
    const list = [];
    for (const row of rows) {
      const { jobId: id, at = 0 } = fromJson(row.last, {});
      const jobId = await running(deps, id);
      list.push({
        projectId: String(row.id),
        project: String(row.name),
        open: Number(row.total ?? 0),
        jobId,
        due: !jobId && deps.clock.now() - at >= DAY_MS,
      });
    }
    return list.filter(({ open, jobId }) => open || jobId);
  };

/** Queue the first compatible group whose branch is ready to continue.
 * @param {Deps} deps - Transaction
 * @param {Followup[]} items - Eligible project candidates
 * @param {Actor} actor - Caller
 * @param {JobOptions & {enqueue:Enqueue}} options - Queue entry point
 * @returns {ReturnType<typeof claim>} The queued group */
async function claimRelated(deps, items, actor, options) {
  const targets = await targetsOf(deps, items);
  const { bases, required } = targets;
  const known = required
    ? items.filter(item => !item.workId || bases.has(item.workId))
    : items;
  if (!known.length) {
    throw conflict('No follow-ups with a known base branch to clean up');
  }
  const ordered = known.toSorted(inOrder(options.include));
  const groups = await pendingFixes(deps, ordered, targets);
  for (const [id, group] of groups) {
    const batch = related(group, bases, options.include);
    if (!id) {
      return claim(deps, batch, actor, { ...options, plan: {} });
    }
    const root = await lockJob(deps, id);
    const plan = await continuation(deps, root);
    if (plan) {
      return claim(deps, batch, actor, { ...options, plan });
    }
  }
  throw conflict('Wait for a running fix to create its branch and try again.');
}

/** @param {Deps} deps - Services
 * @param {Enqueue} enqueue - Queue
 * @param {(scope:Scope,condition:string,params:string[])=>Promise<Followup[]>} find - Scoped records
 * @returns {{ cleanUp: (scope: Scope, ref: string, actor: Actor, options?:
 * JobOptions) => ReturnType<typeof claim>, cleanUps: ReturnType<typeof
 * makeOverview>, postpone: (projectId: string) => Promise<void> }} The clean-up
 * operations. */
export const makeCleanUp = (deps, enqueue, find) => {
  /** One job per project at a time, however it was asked for.
   * @param {Project} project - Where
   * @param {Scope} scope - Authorized visibility
   * @param {Actor} actor - Caller
   * @param {JobOptions & {enqueue:Enqueue}} options - Queue entry point
   * @returns {ReturnType<typeof claim>} The job just queued for the project. */
  const start = async (project, scope, actor, options) => {
    await lockChoice(deps, project.id);
    const last = await getValue(deps, FOLLOWUP_CLEAN_UPS, project.id);
    const active = await running(deps, last?.jobId);
    if (active) {
      throw conflict(
        `A clean-up is already running in ${project.name}: ${active}`
      );
    }
    const found = await find(
      scope,
      `${candidates(deps, actor.by)} AND f.project_id=?`,
      [project.id]
    );
    const open = allowed(found, options.include);
    const items = await allowedTests(deps, project.id, open, actor);
    if (!items.length) {
      const hint = found.some(item => item.rule === JOB_NOTICED)
        ? '. What jobs filed is taken only when named in include'
        : '';
      throw conflict(
        `Nothing to clean up in ${project.name}${hint}`,
        // Tests that have to wait are all there is.
        open.length ? { heldBack: true } : undefined
      );
    }
    const queued = await claimRelated(deps, items, actor, options);
    await setValue(deps, {
      namespace: FOLLOWUP_CLEAN_UPS,
      key: project.id,
      value: { jobId: queued.jobId, at: deps.clock.now() },
    });
    return queued;
  };
  return {
    /** Queue one clean-up job for a project unless one still runs.
     * @param {Scope} scope - Authorized visibility
     * @param {string} ref - Project name or id
     * @param {Actor} actor - Caller
     * @param {JobOptions} [options] - Another queue entry point
     * @returns {ReturnType<typeof claim>} The queued clean-up job. */
    cleanUp: async (scope, ref, actor, options = {}) => {
      const project = await deps.projects.get(ref);
      if (scope.projects && !scope.projects.includes(project.id)) {
        throw notFound(`project ${ref} not found`);
      }
      return deps.tx.run(() =>
        start(project, scope, actor, { enqueue, ...options })
      );
    },
    cleanUps: makeOverview(deps),
    /** Wait a day before another attempt after one that could not start, unless
     * somebody started one meanwhile.
     * @param {string} projectId - Project
     * @returns {Promise<void>} Settles once the attempt time is stored. */
    postpone: projectId =>
      deps.tx.run(async () => {
        await lockChoice(deps, projectId);
        const last = await getValue(deps, FOLLOWUP_CLEAN_UPS, projectId);
        const active = await running(deps, last?.jobId);
        if (!active) {
          await setValue(deps, {
            namespace: FOLLOWUP_CLEAN_UPS,
            key: projectId,
            value: { at: deps.clock.now() },
          });
        }
      }),
  };
};
