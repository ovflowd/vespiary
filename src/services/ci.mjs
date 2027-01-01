import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { parseRemote } from '#git/remote.mjs';
import { fromJson } from '#store/columns.mjs';
import { inProjects, sqlList } from '#store/sql.mjs';

import { causeState } from './ci-cause.mjs';
import { repairLanded } from './ci-repair-landed.mjs';
import { otherRelease } from './ci-repair-limits.mjs';
import { leaveSteps, unfinished, withRepairs } from './ci-repair-steps.mjs';
import { repairPass } from './ci-repair.mjs';
import { incidentsOf, openSteps, readSteps, saveSteps } from './ci-steps.mjs';

/** @import {Project,Job,ServiceDeps,Services} from './types.d.ts' */
/** @typedef {Parameters<typeof repairPass>[0]} CiDeps */
/** @import {Watch,Snapshot,Result} from '#git/ci/types.d.ts' */
/** @typedef {ReturnType<typeof incidentsOf>[number] & {project:string,name:string}} Incident */

export const ciSettings = z.strictObject({
  observe: z.boolean().default(true),
  workflows: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  notify: z.boolean().default(true),
});

/** Read observation defaults for projects with legacy overrides.
 * @param {unknown} value - Stored CI override
 * @returns {z.infer<typeof ciSettings>} The stored override, or the defaults
 * when it is invalid.
 */
const readCiSettings = value =>
  ciSettings.safeParse(value).data ?? ciSettings.parse({});

/** @typedef {Parameters<typeof saveSteps> extends [any, any, ...infer P] ? P : never} StepPass */
/** @typedef {Pick<Project,'source'|'defaultBranch'|'providerOverrides'> & {sourceKind:string}} Source */
/**
 * @param {Source} p - Saved project
 * @returns {z.infer<typeof ciSettings> | undefined} CI settings for a GitHub
 * project; nothing for other sources.
 */
export function settingsFor(p) {
  try {
    if (
      p.sourceKind === 'git' &&
      parseRemote(p.source)?.host === 'github.com'
    ) {
      return readCiSettings(p.providerOverrides?.ci);
    }
  } catch {
    // A malformed remote cannot identify a GitHub repository.
  }
}

/** Separate histories after a change of repository, branch or workflow selection.
 * @param {Source} p - Project
 * @returns {string} A key that changes whenever the observed history no longer
 * applies.
 */
export const fingerprint = p =>
  JSON.stringify([p.source, p.defaultBranch, settingsFor(p)?.workflows]);

/** What the records of red steps are about. They outlive another default branch,
 * and `fingerprint` stays as older members of the cluster compute it.
 * @param {Source} p - Project
 * @returns {string} A key that changes with the repository or the selection */
export const stepConfig = p =>
  JSON.stringify([p.source, settingsFor(p)?.workflows]);

/** @param {Source} p - Project
 * @returns {string|undefined} What its records are about, while CI is observed */
const repairConfig = p => (settingsFor(p)?.observe ? stepConfig(p) : undefined);

/** An empty target tracks the moving default branch. Jobs pin the published SHA.
 * @param {Pick<ServiceDeps,'store'>} deps - Transaction
 * @param {string} project - Project id
 * @param {string} [target] - Exact commit
 */
export async function schedule({ store }, project, target = '') {
  // A confirmed landing can outlive its project. Keep the landing transaction intact.
  await store.run(
    `INSERT INTO ci_watch(project_id,target,revision,due,snapshot)
    SELECT id,?,?,0,'{}' FROM projects WHERE id=? ON CONFLICT(project_id,target)
    DO UPDATE SET revision=excluded.revision,due=0`,
    [target, randomUUID(), project]
  );
}

/** @param {ServiceDeps} deps - Job transaction
 * @param {string} project - Project id
 * @param {Record<string,unknown>} metadata - Publication receipt */
export async function published(deps, project, { pushed, commit }) {
  if (
    pushed === true &&
    typeof commit === 'string' &&
    /^[a-f0-9]{40}$/.test(commit)
  ) {
    await schedule(deps, project, commit);
  }
}

/** Ignore an in-flight answer overtaken by a push, refresh or leader change.
 * @param {ServiceDeps} deps - Shared services
 * @param {Watch} watch - Fenced work
 * @param {Snapshot} next - Updated observation
 * @param {{due:number|null,result?:Result}} update - Next check and fresh result
 */
async function save({ store, tx }, watch, next, { due, result }) {
  const { project, target, revision } = watch;
  await tx.run(async () => {
    const changed = await store.run(
      `UPDATE ci_watch SET revision=?,due=?,snapshot=?
      WHERE project_id=? AND target=? AND revision=?`,
      [randomUUID(), due, JSON.stringify(next), project, target, revision]
    );
    if (!changed.changes) {
      return;
    }
    if (result && next.source) {
      await store.run(
        `INSERT INTO ci_results(project_id,sha,source,result)
      VALUES(?,?,?,?) ON CONFLICT(project_id,sha)
      DO UPDATE SET source=excluded.source,result=excluded.result`,
        [
          project,
          result.sha,
          next.source,
          JSON.stringify({ config: next.config, result }),
        ]
      );
    }
    if (
      watch.snapshot.problem !== next.problem ||
      (result &&
        JSON.stringify(watch.snapshot.current) !== JSON.stringify(result))
    ) {
      await tx.append(
        'ci.updated',
        { kind: 'project', id: project },
        {
          projectId: project,
          sha: next.current?.sha,
          state: next.current?.state,
        }
      );
    }
    if (target && due === null) {
      await store.run('DELETE FROM ci_watch WHERE project_id=? AND target=?', [
        project,
        target,
      ]);
    }
  });
}

/** Resolve only the requested commits in their current repositories.
 * @param {ServiceDeps} deps - Database
 * @param {string[]} commits - Pinned heads
 * @returns {Promise<Map<string,Result>>} CI by project and SHA */
async function resultsFor({ store }, commits) {
  if (!commits.length) {
    return new Map();
  }
  const rows = await store.all(
    `SELECT c.*,p.provider_overrides,p.source_kind,p.default_branch FROM ci_results c JOIN projects p
    ON p.id=c.project_id AND p.source=c.source WHERE c.sha IN ${sqlList(commits)}`,
    commits
  );
  const results = new Map();
  for (const row of rows) {
    const project = {
      sourceKind: row.source_kind,
      source: row.source,
      defaultBranch: row.default_branch,
      providerOverrides: fromJson(row.provider_overrides, {}),
    };
    const saved = fromJson(row.result, null);
    if (
      settingsFor(project)?.observe &&
      saved?.config === fingerprint(project)
    ) {
      results.set(row.project_id + row.sha, saved.result);
    }
  }
  return results;
}

/** @param {ServiceDeps} deps - Store
 * @param {Job[]} jobs - Visible page
 * @returns {Promise<(Job & { ci: Result | undefined })[]>} The jobs with the CI
 * result of their pushed commit.
 */
async function decorate(deps, jobs) {
  const commits = jobs.flatMap(j =>
    j.metadata.pushed === true && typeof j.metadata.commit === 'string'
      ? [j.metadata.commit]
      : []
  );
  const results = await resultsFor(deps, commits);
  return jobs.map(j => {
    const ci =
      j.metadata.pushed === true
        ? results.get(j.projectId + j.metadata.commit)
        : undefined;
    return { ...j, ci };
  });
}

/** Published jobs can predate the observer or the account's read grant.
 * @param {Services} services - Daemon
 * @param {Job} job - Visible job
 * @param {boolean} admin - Owner controls
 * @returns {Promise<Awaited<ReturnType<Services['ci']['decorate']>>[number] & {
 * ciRefresh?: boolean }>} The job, flagged when an admin can still fetch its
 * result.
 */
export async function jobWithCi(services, job, admin) {
  const [shown] = await services.ci.decorate([job]);
  if (!admin || shown.ci || job.metadata.pushed !== true) {
    return shown;
  }
  const project = await services.projects.find(job.projectId, { idOnly: true });
  return project && settingsFor(project)?.observe
    ? { ...shown, ciRefresh: true }
    : shown;
}

/** Keep the last observation for context, including snapshots from older daemons.
 * @param {Snapshot} snapshot - Branch observation
 * @param {string} problem - Reason for invalidation
 * @returns {Snapshot} Inactive observation */
export function stale(snapshot, problem) {
  const { current, observedAt, red: incident, ...rest } = snapshot;
  const last = current
    ? {
        sha: current.sha,
        state: current.state,
        at: observedAt ?? incident?.at ?? snapshot.started,
      }
    : snapshot.last;
  return { ...rest, last, problem };
}

/** Current default branch observations of a scope, without those a changed
 * project or a failed read made worthless.
 * @param {Pick<ServiceDeps,'store'>} deps - Database
 * @param {readonly string[]|null} ids - Projects
 * @returns {Promise<{ id: any, name: any, settings: z.infer<typeof ciSettings>,
 * snapshot: Snapshot }[]>} Observed projects whose snapshot still matches their
 * configuration.
 */
async function observed({ store }, ids) {
  const [where, ...params] = inProjects('p.id', ids) || ['1 = 1'];
  const rows = await store.all(
    `SELECT p.id,p.name,p.source,p.default_branch,p.provider_overrides,c.snapshot
 FROM ci_watch c JOIN projects p ON p.id=c.project_id
 WHERE c.target='' AND p.source_kind='git' AND ${where}`,
    params
  );
  return rows.flatMap(r => {
    const snapshot = /** @type {Snapshot} */ (JSON.parse(r.snapshot));
    const p = {
      sourceKind: 'git',
      source: r.source,
      defaultBranch: r.default_branch,
      providerOverrides: fromJson(r.provider_overrides, {}),
    };
    const settings = settingsFor(p);
    return settings?.observe &&
      !snapshot.problem &&
      snapshot.config === fingerprint(p)
      ? [{ id: r.id, name: r.name, settings, snapshot }]
      : [];
  });
}

/** Scope before loading any incident details.
 * @param {CiDeps} deps - Services
 * @param {string[]|null} ids - Readable projects
 * @param {boolean} notify - Only projects that notify
 * @returns {Promise<Incident[]>} What is red on the branches work lands on */
async function red(deps, ids, notify) {
  const mains = await observed(deps, ids);
  const snapshots = new Map(mains.map(main => [main.id, main.snapshot]));
  const steps = await openSteps(deps, ids);
  const projects = Map.groupBy(steps, step => step.project);
  const [where, ...params] = inProjects('id', ids) || ['1 = 1'];
  const rows = await deps.store.all(
    `SELECT id,name,source,source_kind,default_branch,provider_overrides FROM projects WHERE ${where}`,
    params
  );
  const incidents = [];
  for (const row of rows) {
    const p = {
      sourceKind: row.source_kind,
      source: row.source,
      defaultBranch: row.default_branch,
      providerOverrides: fromJson(row.provider_overrides, {}),
    };
    const settings = settingsFor(p);
    if (!settings?.observe || (notify && !settings.notify)) {
      continue;
    }
    const config = stepConfig(p);
    const own = projects.get(row.id)?.filter(s => s.config === config) ?? [];
    const shown = await withRepairs(deps, row.id, own);
    for (const incident of incidentsOf(shown, snapshots.get(row.id))) {
      if (!notify || !incident.working) {
        incidents.push({ ...incident, project: row.id, name: row.name });
      }
    }
  }
  return incidents;
}

/** Default branches whose CI passes, and since when that is known: every run
 * of the commit started then or later. A choice of workflows says nothing about
 * the others, and neither does a commit for which every run was skipped.
 * @param {Pick<ServiceDeps,'store'>} deps - Database
 * @param {string[]} ids - Projects
 * @returns {Promise<Map<string,{branch:string,sha:string,since:number}>>} By project */
export async function passing(deps, ids) {
  const mains = await observed(deps, ids);
  return new Map(
    mains.flatMap(({ id, settings, snapshot: { branch, current } }) => {
      const runs = current?.runs ?? [];
      const starts = runs.map(run => run.start ?? 0);
      const whole =
        !settings.workflows.length && runs.some(run => !run.skipped);
      return branch && current?.state === 'passing' && whole
        ? [[id, { branch, sha: current.sha, since: Math.min(...starts) }]]
        : [];
    })
  );
}

/**
 * @param {CiDeps} deps - Services
 * @returns {{ repair: (project: string, facts: Parameters<typeof repairPass>[2])
 * => ReturnType<typeof repairPass>, repairLanded: (project: string, branch:
 * string) => Promise<unknown>, unfinished: () => Promise<Set<string>>, cause:
 * (project: Parameters<typeof causeState>[1], failure: Parameters<typeof
 * causeState>[2]) => ReturnType<typeof causeState>, leave: (project: string, steps: string[])
 * => Promise<void>, schedule: (id: string, sha?: string) => Promise<void>, landed:
 * (id: string, branch: string) => Promise<void>, decorate: (jobs: Job[]) =>
 * ReturnType<typeof decorate>, save: (watch: Watch, next: Snapshot, due: number
 * | null, result?: Result) => ReturnType<typeof save>, due: () =>
 * Promise<Watch[]>, mains: (id?: string) => Promise<Map<string, Snapshot>>,
 * red: (ids: string[] | null, notify?: boolean) => ReturnType<typeof red>,
 * repairsWait: () => ReturnType<typeof otherRelease>,
 * readSteps: (scope: { project: string, config: string }) =>
 * ReturnType<typeof readSteps>, saveSteps: (scope: { project: string, config:
 * string }, ...pass: StepPass) => Promise<void>,
 * results: (commits: string[]) => ReturnType<typeof resultsFor> }} The CI
 * operations over this store.
 */
export function createCiService(deps) {
  const { store, clock } = deps;
  return {
    /** @param {string} project - Project id
     * @param {Parameters<typeof repairPass>[2]} facts - What GitHub said so far
     * @returns {ReturnType<typeof repairPass>} What to ask GitHub next */
    repair: (project, facts) =>
      repairPass(deps, { project, configOf: repairConfig }, facts),
    /** @param {string} project - Project id
     * @param {string} branch - Where the queue lands
     * @returns {Promise<unknown>} Why the queue refused a job, if it did */
    repairLanded: (project, branch) => repairLanded(deps, project, branch),
    /** @returns {Promise<Set<string>>} Projects with a repair to end */
    unfinished: () => unfinished(deps),
    /** @param {Parameters<typeof causeState>[1]} project - Project
     * @param {Parameters<typeof causeState>[2]} failure - Failed queue entry
     * @returns {ReturnType<typeof causeState>} What is known about its cause */
    cause: (project, failure) => causeState(deps, project, failure),
    /** @param {string} project - Project id
     * @param {string[]} steps - Records of red steps
     * @returns {Promise<void>} Settles once nobody hears of them any more */
    leave: (project, steps) => leaveSteps(deps, project, steps),
    /** @param {string} id - Project
     * @param {string} [sha] - Published job commit
     * @returns {Promise<void>} Settles once the commit is queued for
     * observation.
     */
    schedule: (id, sha) => schedule(deps, id, sha),
    /** Invalidate a confirmed landing before the next observer tick.
     * @param {string} id - Project
     * @param {string} branch - Updated ref */
    async landed(id, branch) {
      await schedule(deps, id);
      const row = await store.get(
        "SELECT snapshot,revision FROM ci_watch WHERE project_id=? AND target=''",
        [id]
      );
      if (!row) {
        return;
      }
      const snapshot = /** @type {Snapshot} */ (JSON.parse(row.snapshot));
      if (snapshot.branch === branch && snapshot.current) {
        await save(
          deps,
          { project: id, target: '', revision: row.revision, due: 0, snapshot },
          stale(snapshot, 'Branch updated. Checking CI.'),
          { due: 0 }
        );
      }
    },
    /**
     * @param {Job[]} jobs - Page
     * @returns {ReturnType<typeof decorate>} The page with CI results attached.
     */
    decorate: jobs => decorate(deps, jobs),
    /** @param {Watch} watch - Original work
     * @param {Snapshot} next - Observed state
     * @param {number|null} due - Next deadline
     * @param {Result} [result] - Fresh result
     * @returns {ReturnType<typeof save>} Settles once the observation is
     * stored.
     */
    save: (watch, next, due, result) =>
      save(deps, watch, next, { due, result }),
    /** @returns {Promise<Watch[]>} Due work */
    async due() {
      const rows = await store.all(
        'SELECT * FROM ci_watch WHERE due<=? ORDER BY due LIMIT 50',
        [clock.now()]
      );
      return rows.map(r => ({
        project: r.project_id,
        target: r.target,
        due: Number(r.due),
        revision: r.revision,
        snapshot: JSON.parse(r.snapshot),
      }));
    },
    /** @param {string} [id] - Single project
     * @returns {Promise<Map<string,Snapshot>>} Latest branch observations */
    async mains(id) {
      const rows = await store.all(
        `SELECT project_id,snapshot FROM ci_watch WHERE target='' ${id ? 'AND project_id=?' : ''}`,
        id ? [id] : []
      );
      return new Map(rows.map(r => [r.project_id, JSON.parse(r.snapshot)]));
    },
    /** @param {string[]|null} ids - Read scope
     * @param {boolean} [notify] - Limit to subscribed projects
     * @returns {ReturnType<typeof red>} The incidents in scope.
     */
    red: (ids, notify = false) => red(deps, ids, notify),
    /** @returns {ReturnType<typeof otherRelease>} Why no repair starts in this cluster */
    repairsWait: () => otherRelease(deps),
    /** @param {{project:string,config:string}} scope - What the records are about
     * @returns {ReturnType<typeof readSteps>} What a pass starts from */
    readSteps: ({ project, config }) => readSteps(deps, project, config),
    /** @param {{project:string,config:string}} scope - What the records are about
     * @param {StepPass} pass - What it started from and what it found
     * @returns {Promise<void>} Settles once all of it is stored */
    saveSteps: (scope, ...pass) => saveSteps(deps, scope, ...pass),
    /**
     * @param {string[]} commits - Visible merge heads
     * @returns {ReturnType<typeof resultsFor>} CI results by commit.
     */
    results: commits => resultsFor(deps, commits),
  };
}

/** @param {Project} project - Visible project
 * @param {Map<string,Snapshot>} mains - Branch state
 * @returns {Project | (Project & { ci: { settings: z.infer<typeof ciSettings>,
 * current: Snapshot['current'], last: Snapshot['last'], history:
 * Snapshot['history'], problem: Snapshot['problem'], branch:
 * Snapshot['branch'], observedAt: Snapshot['observedAt'] } })} The project,
 * with its CI state when it is observed.
 */
export function withCi(project, mains) {
  const settings = settingsFor(project);
  if (!settings) {
    return project;
  }
  const saved = mains.get(project.id);
  const ci =
    settings.observe && saved?.config === fingerprint(project) ? saved : {};
  const { current, last, history, problem, branch } = ci.problem
    ? stale(ci, ci.problem)
    : ci;
  return {
    ...project,
    ci: {
      settings,
      current,
      last,
      history,
      problem,
      branch,
      observedAt: ci.observedAt,
    },
  };
}
