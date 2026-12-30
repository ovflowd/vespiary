import { randomUUID } from 'node:crypto';

import { withoutMarks } from '#core/text.mjs';
import { repositoryOf } from '#git/remote.mjs';
import { forUpdate, inProjects, sqlList } from '#store/sql.mjs';

import { rowsOf, saveResults } from './check-history.mjs';
import { compareAndSet, getValue } from './kv.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @import { Cause, Run, RunResult, Snapshot, StepFailure, StepRecord } from '#git/ci/types.d.ts' */
/** @typedef {{config:string,branches:Record<string,string[]>}} Seen */
/** @typedef {{closed:string[],failed:StepFailure[]}} Changes */

/** The finished runs already looked at, by project. */
const namespace = 'ci.seen';

/** What a person reads about each cause.
 * @type {Record<Cause,string>} */
const SENTENCES = {
  billing:
    'GitHub did not start it because of a failed payment or a spending limit',
  runner: 'GitHub lost contact with the self-hosted runner',
  unknown: 'The cause is not known yet',
};
/** @param {StepRecord} record - Red step
 * @returns {string} Fixed words, never those of a log or an annotation */
const sentenceOf = ({ cause, reason }) => reason ?? SENTENCES[cause];

/** The names come from the repository. Without these signs none can pass for a
 * link or a format of Vespiary in a chat.
 * @param {{workflow:string,job:string}} step - Red step
 * @returns {string} Its name */
const stepName = ({ workflow, job }) =>
  [workflow, job].map(withoutMarks).filter(Boolean).join(' / ');

/** @param {Record<string,any>} row - Stored record
 * @returns {StepRecord & {project:string,config:string}} The record */
const recordOf = row => ({
  id: row.id,
  project: row.project_id,
  branch: row.branch,
  workflowId: Number(row.workflow_id),
  workflow: row.workflow,
  job: row.job,
  config: row.config,
  notice: row.notice,
  cause: row.cause,
  sha: row.sha,
  url: row.url,
  runId: Number(row.run_id),
  attempt: Number(row.attempt),
  jobId: row.job_id === null ? null : Number(row.job_id),
  openedAt: Number(row.opened_at),
  left: row.left_at !== null,
});

/** @param {Pick<ServiceDeps,'store'>} deps - Database
 * @param {readonly string[]|null} ids - Projects
 * @returns {Promise<ReturnType<typeof recordOf>[]>} Their red steps, oldest first */
export async function openSteps({ store }, ids) {
  const [where, ...params] = inProjects('project_id', ids) || ['1 = 1'];
  const rows = await store.all(
    `SELECT * FROM ci_steps WHERE ${where} ORDER BY opened_at, id`,
    params
  );
  return rows.map(recordOf);
}

/** What a pass starts from. Another repository or choice of workflows starts over.
 * @param {ServiceDeps} deps - Database
 * @param {string} project - Project id
 * @param {string} config - What its records are about
 * @returns {Promise<{stored:Seen|undefined,branches:Seen['branches'],open:StepRecord[]}>}
 * The value to fence on, the runs seen on each branch and the open records */
export async function readSteps(deps, project, config) {
  /** @type {Seen|undefined} */
  const stored = await getValue(deps, namespace, project);
  const open = await openSteps(deps, [project]);
  return {
    stored,
    branches: stored?.config === config ? stored.branches : {},
    open: open.filter(record => record.config === config),
  };
}

/** Only a bill, or the end of one, is news about a step already red. A runner
 * lost now and then would otherwise be a message each time.
 * @param {StepFailure} failure - Newest failure of the step
 * @param {StepRecord|undefined} record - Its open record
 * @param {Map<string,string>} shared - Messages of this pass by what they are about
 * @returns {string} Which message it belongs to */
function noticeOf({ runId, cause }, record, shared) {
  const billed = cause === 'billing';
  if (record && billed === (record.cause === 'billing')) {
    return record.notice;
  }
  const key = billed ? 'billing' : `${runId} ${cause}`;
  const notice = shared.get(key) ?? randomUUID();
  shared.set(key, notice);
  return notice;
}

/** Open a record, or move an open one to its newest failure.
 * @param {ServiceDeps} deps - Transaction
 * @param {{project:string,config:string}} scope - Project and what its records are about
 * @param {StepFailure} failure - Newest failure of the step
 * @param {string} notice - Message it belongs to */
async function putStep({ store, clock }, { project, config }, failure, notice) {
  const { branch, workflow, job, cause, sha, url } = failure;
  await store.run(
    `INSERT INTO ci_steps(id,project_id,branch,workflow_id,workflow,job,config,notice,cause,sha,url,run_id,attempt,job_id,opened_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,branch,workflow_id,job)
    DO UPDATE SET notice=excluded.notice,cause=excluded.cause,sha=excluded.sha,url=excluded.url,
    run_id=excluded.run_id,attempt=excluded.attempt,job_id=excluded.job_id`,
    [
      randomUUID(),
      project,
      branch,
      failure.workflowId,
      workflow,
      job,
      config,
      notice,
      cause,
      sha,
      url,
      failure.runId,
      failure.attempt,
      failure.jobId,
      clock.now(),
    ]
  );
}

/** GitHub takes its time, and the project can have got another repository. The
 * lock makes such a change wait, which then deletes what is written here.
 * @param {ServiceDeps} deps - Transaction
 * @param {string} project - Project id
 * @param {RunResult[]} results - How the jobs of new runs went
 * @param {string} source - Repository that was read */
async function keepResults(deps, project, results, source) {
  if (!results.length) {
    return;
  }
  const row = await deps.store.get(
    `SELECT source FROM projects WHERE id=?${forUpdate(deps.store)}`,
    [project]
  );
  if (row && repositoryOf(row.source) === repositoryOf(source)) {
    const rows = results.flatMap(({ step, ...result }) =>
      rowsOf({ ...result, project, job: null, node: '', landed: true }, [step])
    );
    await saveResults(deps, rows);
  }
}

/** Save one pass over all watched branches, unless another daemon did meanwhile.
 * @param {ServiceDeps} deps - Database
 * @param {{project:string,config:string}} scope - Project and what its records are about
 * @param {{stored:Seen|undefined,open:StepRecord[]}} before - What the pass started from
 * @param {{branches:Seen['branches'],changes:Changes,results?:RunResult[],source?:string}} pass - Runs seen on each watched branch, what they changed, how their jobs went and in which repository */
export async function saveSteps(deps, scope, before, pass) {
  const { store, tx } = deps;
  const { branches, changes, results = [], source = '' } = pass;
  const { project, config } = scope;
  const { stored } = before;
  const { closed, failed } = changes;
  const value = { config, branches };
  const changed = closed.length + failed.length > 0;
  if (!changed && JSON.stringify(stored) === JSON.stringify(value)) {
    return;
  }
  await tx.run(async () => {
    const mine = await compareAndSet(deps, {
      namespace,
      key: project,
      expected: stored,
      value,
    });
    if (!mine) {
      return;
    }
    const names = Object.keys(branches);
    const gone = await store.run(
      `DELETE FROM ci_steps WHERE project_id=? AND (config<>? ${names.length ? `OR branch NOT IN ${sqlList(names)}` : ''})`,
      [project, config, ...names]
    );
    // One unpaid bill, or one broken run, is one message for all it stops.
    /** @type {Map<string,string>} */
    const shared = new Map();
    for (const record of before.open) {
      if (record.cause === 'billing' && !closed.includes(record.id)) {
        shared.set('billing', record.notice);
      }
    }
    for (const id of closed) {
      await store.run('DELETE FROM ci_steps WHERE id=?', [id]);
    }
    for (const failure of failed) {
      const record = before.open.find(
        old =>
          old.branch === failure.branch &&
          old.workflowId === failure.workflowId &&
          old.job === failure.job
      );
      const notice = noticeOf(failure, record, shared);
      await putStep(deps, scope, failure, notice);
    }
    await keepResults(deps, project, results, source);
    if (changed || gone.changes || results.length) {
      await tx.append(
        'ci.updated',
        { kind: 'project', id: project },
        { projectId: project }
      );
    }
  });
}

/** A failure of the default branch that no record of a red step stands for: a
 * check of another app, a run that opens none, or one that could not be read.
 * @param {Snapshot} snapshot - Default branch
 * @param {StepRecord[]} steps - Open records of the project
 * @returns {Run|undefined} The first such run */
function unexplained({ branch, current }, steps) {
  const failing = current?.runs.filter(r => r.state === 'failing') ?? [];
  const flows = failing.filter(r => r.kind === 'workflow');
  const open = flows.find(
    ({ id, workflowId }) =>
      !steps.some(
        step =>
          step.branch === branch &&
          step.workflowId === workflowId &&
          step.runId >= id
      )
  );
  // The jobs of a run are checks too. Unread, they look like those of an app.
  if (open || flows.some(r => !r.failures.length)) {
    return open;
  }
  const jobs = new Set(flows.flatMap(r => r.failures.map(job => job.id)));
  return failing.find(r => r.kind === 'check' && !jobs.has(r.id));
}

/** One entry per message, and what the page shows without a record.
 * @param {StepRecord[]} steps - Open records of one project
 * @param {Snapshot|undefined} main - Its default branch, if that was read
 * @returns {{branch?:string,sha:string,url?:string,at:number,detail:string,fixable:boolean,since?:string,notice?:string,reason?:string,working?:boolean,steps?:string[]}[]}
 * What is red. A fix job works on the newest commit of the default branch only */
export function incidentsOf(steps, main) {
  const failing = main?.current?.state === 'failing' ? main.current : undefined;
  const groups = Map.groupBy(
    steps.filter(s => !s.left),
    s => s.notice
  );
  const incidents = [...groups.values()].map(group => {
    const [first] = group;
    const { branch, sha, url, openedAt, notice, cause, working } = first;
    const count = group.length > 1 ? `${group.length} steps, first ` : '';
    return {
      branch,
      sha,
      url,
      at: openedAt,
      notice,
      detail: count + stepName(first),
      reason: sentenceOf(first),
      working,
      steps: group.map(({ id }) => id),
      fixable:
        !working &&
        branch === main?.branch &&
        sha === failing?.sha &&
        cause !== 'billing' &&
        cause !== 'runner',
    };
  });
  const other = main && failing && unexplained(main, steps);
  if (!other || !main.red || failing?.sha !== main.red.sha) {
    return incidents;
  }
  const job = other.failures[0]?.name ?? '';
  const detail = stepName({ workflow: other.name, job });
  return [
    ...incidents,
    { ...main.red, branch: main.branch, url: other.url, detail, fixable: true },
  ];
}
