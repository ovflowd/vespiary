/** What Vespiary remembers about red steps: which repair each belongs to, what
 * was found out, and what a person was told. */

import { randomUUID } from 'node:crypto';

import { DAY_MS, HOUR_MS } from '#core/constants.mjs';
import { hasErrorCode, notFound } from '#core/errors.mjs';
import { assignments, forUpdate, sqlList } from '#store/sql.mjs';

import {
  CI_REPAIR,
  ENDS_WITH_REPAIR,
  isRepairOn,
  otherRelease,
  isRepairPaused,
  LANDED,
  LIMITS,
  TOLD,
} from './ci-repair-limits.mjs';
import { openSteps } from './ci-steps.mjs';
import { QUEUE_STATES } from './constants.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { StepRecord } from '#git/ci/types.d.ts' */
/** @import { Project, ProjectsService, QueueService, ServiceDeps, SettingsService } from './types.d.ts' */
/** @typedef {ServiceDeps & {settings:SettingsService,projects:ProjectsService,queue:QueueService}} Deps */
/** @typedef {{record:StepRecord,row:Row}} Step A red step and what Vespiary did about it */
/** @typedef {keyof typeof TOLD} Told */

const WEEK_MS = 7 * DAY_MS;
const WORKING = 'Vespiary is working on it';
/** Why Vespiary itself takes back a job, so nobody stopped this repair. */
export const NOTHING_LEFT = 'This CI repair has nothing left to do';
export const NOT_STARTED = 'It did not start within six hours';

/** @param {StepRecord} record - Red step
 * @param {Row} row - Step of a repair
 * @returns {boolean} Whether both are the same step */
const isSame = ({ branch, workflowId, job }, row) =>
  row.branch === branch &&
  Number(row.workflow_id) === workflowId &&
  row.job === job;

/** @param {Step} step - Red step
 * @returns {boolean} Whether it failed again since the row was written */
export const failedAgain = ({ record, row }) =>
  record.runId > Number(row.run_id) ||
  (record.runId === Number(row.run_id) && record.attempt > Number(row.attempt));

/** @param {Pick<ServiceDeps,'store'>} deps - Transaction
 * @param {Row} row - Step of a repair, updated as well
 * @param {Record<string,SqlValue>} changes - New values */
export async function put({ store }, row, changes) {
  const { set, params } = assignments(changes);
  await store.run(`UPDATE ci_repair_steps SET ${set} WHERE id = ?`, [
    ...params,
    row.id,
  ]);
  Object.assign(row, changes);
}

/** Whether these steps need a job that has not started, which must have an end.
 * @param {Deps} deps - Transaction
 * @param {Step[]} steps - Steps of one repair
 * @param {boolean} waiting - Keeps the start of a wait that goes on */
export async function setWaiting(deps, steps, waiting) {
  for (const { row } of steps) {
    if (Boolean(row.waits_since) !== waiting) {
      const since = waiting ? deps.clock.now() : null;
      await put(deps, row, { waits_since: since });
    }
  }
}

/** Stop, with one message for all these steps.
 * @param {Deps} deps - Transaction
 * @param {Step[]} steps - Steps of one repair
 * @param {Told} told - Why a person is needed */
export async function tell(deps, steps, told) {
  const notice = randomUUID();
  for (const { row } of steps) {
    await put(deps, row, { told, notice, cause_job: null, waits_since: null });
  }
  const [{ row }] = steps;
  await deps.tx.append(
    'ci.updated',
    { kind: 'project', id: row.project_id },
    { projectId: row.project_id }
  );
}

/** Locks the project of repairs, so that one decision about them is made at a
 * time. Rows FOR UPDATE, first those of the jobs it may take back: whoever ends
 * or resumes a job locks that before the project.
 * @param {Pick<ServiceDeps,'store'>} deps - Transaction
 * @param {string} project - Project id
 * @returns {Promise<boolean>} Whether it has all of them, and no other job came
 * while it waited for the project. None can come after that. */
async function lockRepairs({ store }, project) {
  const lock = forUpdate(store);
  const jobs = `SELECT id FROM jobs WHERE project_id = ? AND state IN ${sqlList(QUEUE_STATES)}
     AND created_by IN ${sqlList(ENDS_WITH_REPAIR)}
     AND (metadata ->> 'ciRepair') IS NOT NULL ORDER BY id`;
  const params = [project, ...QUEUE_STATES, ...ENDS_WITH_REPAIR];
  const held = await store.all(jobs + lock, params);
  await store.get(`SELECT id FROM projects WHERE id = ?${lock}`, [project]);
  const now = await store.all(jobs, params);
  const ids = new Set(held.map(({ id }) => id));
  return now.every(({ id }) => ids.has(id));
}

/** Decides about the repairs of a project in one transaction that holds
 * `lockRepairs`, from the start again if a job came meanwhile: locked only now,
 * it would be locked after the project.
 * @template T
 * @param {Pick<ServiceDeps,'store'|'tx'>} deps - Services
 * @param {string} project - Project id
 * @param {() => Promise<T>} decide - What to do
 * @returns {Promise<T>} What it returned */
export async function withLockedRepairs(deps, project, decide) {
  for (;;) {
    const done = await deps.tx.run(async () => {
      const all = await lockRepairs(deps, project);
      if (!all) {
        return;
      }
      const value = await decide();
      return { value };
    });
    if (done) {
      return done.value;
    }
  }
}

/** Take back jobs that Vespiary started by itself for repairs that are over.
 * What waits in the merge queue stays: a person decides about that.
 * @param {Deps} deps - Transaction
 * @param {string} project - Project id
 * @param {(repair:string)=>boolean} isOver - Which repairs
 * @param {{states:readonly string[],reason:string,creators?:readonly string[]}} how - Which of their jobs, and why */
async function cancelJobs(
  { store, queue },
  project,
  isOver,
  { states, reason, creators = ENDS_WITH_REPAIR }
) {
  const jobs = await store.all(
    `SELECT id, metadata ->> 'ciRepair' AS repair FROM jobs WHERE project_id = ?
     AND state IN ${sqlList(states)} AND created_by IN ${sqlList(creators)}
     AND (metadata ->> 'ciRepair') IS NOT NULL ORDER BY id`,
    [project, ...states, ...creators]
  );
  for (const { id, repair } of jobs) {
    if (isOver(repair)) {
      await queue.cancel(id, { by: CI_REPAIR, reason });
    }
  }
}

/** Projects where a repair may still have to be ended, also with the switch off.
 * @param {Pick<ServiceDeps,'store'>} deps - Database
 * @returns {Promise<Set<string>>} Their ids */
export async function unfinished({ store }) {
  const rows = await store.all(
    `SELECT project_id FROM ci_repair_steps WHERE closed_at IS NULL
     UNION SELECT project_id FROM jobs WHERE state IN ('queued', 'parked')
     AND created_by IN ${sqlList(ENDS_WITH_REPAIR)} AND (metadata ->> 'ciRepair') IS NOT NULL`,
    ENDS_WITH_REPAIR
  );
  return new Set(rows.map(row => String(row.project_id)));
}

/** A name can hold the number or the commit of its run.
 * @param {string} job - Name of a job
 * @returns {string} What stays the same in every run */
const plainName = job => job.replaceAll(/\b[\da-f]{7,}\b|\d+/gi, '#');

/** @param {StepRecord} record - Red step
 * @param {Row} row - Its row
 * @param {Row[]} rows - Rows of the last week
 * @param {number} now - Clock
 * @returns {number} In how many other repairs this step had a job in a week */
function repairedBefore({ branch, workflowId, job }, { repair }, rows, now) {
  const same = rows.filter(
    other =>
      other.repair !== repair &&
      other.branch === branch &&
      Number(other.workflow_id) === workflowId &&
      plainName(other.job) === plainName(job) &&
      Number(other.repaired_at) > now - WEEK_MS
  );
  return new Set(same.map(other => other.repair)).size;
}

/** Start the row of a red step, in the repair it belongs to.
 * @param {Deps} deps - Transaction
 * @param {string} project - Project id
 * @param {StepRecord} record - Red step without an open row
 * @param {Row[]} rows - Rows of the last week, extended
 * @returns {Promise<Step>} The step */
async function join(deps, project, record, rows) {
  const now = deps.clock.now();
  const own = rows.filter(row => isSame(record, row));
  const active = rows.find(
    ({ branch, closed_at: closed, told }) =>
      branch === record.branch && !closed && !told
  );
  const last = own.findLast(
    row => Number(row.closed_at) > now - DAY_MS || row.repair === active?.repair
  );
  const failure = {
    run_id: record.runId,
    attempt: record.attempt,
    opened_at: now,
    waits_since: now,
  };
  let row = last;
  if (last) {
    // Red again so soon is the same repair, but maybe another cause.
    await put(deps, last, {
      ...failure,
      closed_at: null,
      verdict: null,
      cause_job: null,
      told: null,
      notice: null,
    });
  } else {
    row = {
      id: randomUUID(),
      repair: active?.repair ?? randomUUID(),
      project_id: project,
      branch: record.branch,
      workflow_id: record.workflowId,
      job: record.job,
      ...failure,
    };
    const names = Object.keys(row);
    await deps.store.run(
      `INSERT INTO ci_repair_steps(${names.join(',')}) VALUES ${sqlList(names)}`,
      Object.values(row)
    );
    rows.push(row);
  }
  const step = { record, row: /** @type {Row} */ (row) };
  if (repairedBefore(record, step.row, rows, now) >= LIMITS.week) {
    await tell(deps, [step], 'week');
  }
  return step;
}

/** Bring the rows in line with what is red now, and end repairs without any.
 * @param {Deps} deps - Transaction
 * @param {Project} project - Locked project
 * @param {string|undefined} config - What its records are about, nothing while repairs are off
 * @returns {Promise<Step[]>} Steps to work on, without those of a paused branch */
export async function follow(deps, project, config) {
  const { store, clock } = deps;
  const now = clock.now();
  const all = await openSteps(deps, [project.id]);
  // Without a config there is none, so every repair ends.
  const records = all.filter(r => r.config === config && !r.left);
  const rows = await store.all(
    `SELECT * FROM ci_repair_steps WHERE project_id = ?
     AND (closed_at IS NULL OR closed_at > ?) ORDER BY opened_at, id`,
    [project.id, now - WEEK_MS]
  );
  for (const row of rows) {
    if (!row.closed_at && !records.some(record => isSame(record, row))) {
      await put(deps, row, { closed_at: now });
    }
  }
  /** @type {Map<string,boolean>} */
  const paused = new Map();
  const steps = [];
  for (const record of records) {
    const { branch, cause } = record;
    if (!paused.has(branch)) {
      const stopped = await isRepairPaused(deps, project, branch);
      paused.set(branch, stopped);
    }
    const row = rows.find(item => !item.closed_at && isSame(record, item));
    // GitHub's own words about a bill or a lost runner need no job.
    if (paused.get(branch) || cause !== 'unknown') {
      // Waiting does not count meanwhile. Written once an hour.
      if (row && Number(row.waits_since ?? now) <= now - HOUR_MS) {
        await put(deps, row, { waits_since: now });
      }
      continue;
    }
    if (row) {
      steps.push({ record, row });
    } else {
      const step = await join(deps, project.id, record, rows);
      steps.push(step);
    }
  }
  const open = new Set(
    rows.filter(row => !row.closed_at).map(row => row.repair)
  );
  const over = /** @type {(repair:string)=>boolean} */ (
    repair => !open.has(repair) && !repair.startsWith(LANDED)
  );
  await cancelJobs(deps, project.id, over, {
    states: ['queued', 'parked'],
    reason: NOTHING_LEFT,
    // One pass can be luck, so finished work goes on to its review and a person.
    creators: config === undefined ? ENDS_WITH_REPAIR : [CI_REPAIR],
  });
  return steps;
}

/** A person takes over: quiet until the step passes, and no more jobs. Also
 * the way out for a step whose job was renamed or removed.
 * @param {Deps} deps - Services
 * @param {string} project - Project id
 * @param {string[]} ids - Records of red steps
 * @returns {Promise<void>} */
export const leaveSteps = (deps, project, ids) =>
  withLockedRepairs(deps, project, async () => {
    const { store, clock, tx } = deps;
    const now = clock.now();
    const { changes } = await store.run(
      `UPDATE ci_steps SET left_at = ? WHERE project_id = ? AND left_at IS NULL AND id IN ${sqlList(ids)}`,
      [now, project, ...ids]
    );
    if (!changes) {
      throw notFound('No such red step. Refresh CI and try again');
    }
    const records = await openSteps(deps, [project]);
    const rows = await store.all(
      'SELECT * FROM ci_repair_steps WHERE project_id = ? AND closed_at IS NULL',
      [project]
    );
    const left = rows.filter(row =>
      records.some(record => record.left && isSame(record, row))
    );
    for (const row of left) {
      await put(deps, row, { closed_at: now });
    }
    const kept = new Set(
      rows.filter(row => !row.closed_at).map(row => row.repair)
    );
    const ended = new Set(left.map(row => row.repair));
    await cancelJobs(
      deps,
      project,
      repair => ended.has(repair) && !kept.has(repair),
      {
        states: QUEUE_STATES,
        reason: 'Somebody chose Leave it for the red steps',
      }
    );
    await tx.append(
      'ci.updated',
      { kind: 'project', id: project },
      { projectId: project }
    );
  });

/** Damaged settings must not hide what is red in this project or in others.
 * @param {Deps} deps - Services
 * @param {string} id - Project
 * @returns {Promise<Project|null>} The project, unless its settings are damaged */
async function readable({ projects }, id) {
  try {
    const project = await projects.find(id, { idOnly: true });
    return project;
  } catch (error) {
    if (hasErrorCode(error, 'E_INVALID')) {
      return null;
    }
    throw error;
  }
}

/** @param {Row} row - Step of a repair
 * @returns {number} When it was found, judged or given to a repair, the newest */
const lastMove = row =>
  Math.max(
    Number(row.opened_at),
    Number(row.judged_at),
    Number(row.repaired_at)
  );

/** Say who has to do something about each red step.
 * @param {Deps} deps - Services
 * @param {string} id - Project
 * @param {StepRecord[]} steps - Its open records
 * @returns {Promise<StepRecord[]>} The records, with the words of the repair */
export async function withRepairs(deps, id, steps) {
  if (!steps.length) {
    return steps;
  }
  const rows = await deps.store.all(
    'SELECT * FROM ci_repair_steps WHERE project_id = ? AND closed_at IS NULL',
    [id]
  );
  const project = await readable(deps, id);
  const now = deps.clock.now();
  const shown = [];
  for (const step of steps) {
    const row = rows.find(item => isSame(step, item));
    const told = /** @type {Told|undefined} */ (row?.told ?? undefined);
    let state = {};
    if (step.cause === 'unknown' && told) {
      state = { notice: row?.notice, reason: TOLD[told] };
    } else if (step.cause === 'unknown' && project && isRepairOn(project)) {
      const paused = await isRepairPaused(deps, project, step.branch);
      // The first look takes a minute, and a repair has a day to get ahead.
      // Beyond that people must know, whatever it waits for.
      const working = row
        ? now - lastMove(row) < DAY_MS
        : now - step.openedAt < HOUR_MS;
      const node = await otherRelease(deps);
      if (node) {
        state = { reason: node };
      } else if (!paused && working) {
        state = { working: true, reason: WORKING };
      }
    }
    shown.push({ ...step, ...state });
  }
  return shown;
}
