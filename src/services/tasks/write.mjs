/** Writing tasks down, changing them and putting them in order. */

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden, invalid } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { toJson } from '#store/columns.mjs';
import { assignments } from '#store/sql.mjs';

import { ACTIVE_STATES } from '../constants.mjs';
import { lockProject } from '../queue/rows.mjs';
import { findTask } from './rows.mjs';
import { refresh } from './saved.mjs';

/** @import { Project } from '../types.d.ts' */
/** @import { PlannedTask, TaskDeps, TaskIssue, TaskWriter } from './types.d.ts' */

/** The open tasks one project can have. */
export const OPEN_TASKS_MAX = 500;
const CHANGED = 'This task changed meanwhile. Read it again.';

const title = z.string().trim().min(1).max(200);
const body = z.string().max(20_000);
const issue = z.string().trim().min(1).max(500);
const person = z.string().min(1).max(64);
const revision = z.number().int().min(1);

export const taskInput = z.strictObject({
  project: z.string().min(1),
  title,
  body: body.default(''),
  issue: issue.optional(),
  person: person.optional(),
});

export const taskPatch = z
  .strictObject({
    revision,
    title: title.optional(),
    body: body.optional(),
    issue: issue.nullable().optional(),
    person: person.nullable().optional(),
    stage: z.enum(['open', 'done', 'dropped']).optional(),
  })
  .refine(patch => Object.keys(patch).length > 1, 'Nothing to change');

const neighbour = z.string().min(1).max(64);

export const taskMove = z
  .strictObject({
    to: z.enum(['top', 'up', 'down']).optional(),
    before: neighbour.optional(),
    after: neighbour.optional(),
  })
  .refine(
    move => Object.values(move).filter(Boolean).length === 1,
    'Say one of to, before or after'
  );

export const taskStart = z.strictObject({ revision });

/**
 * @param {Pick<PlannedTask, 'revision'>} task - The task as stored
 * @param {number} seen - The revision somebody read
 * @returns {void}
 * @throws `E_CONFLICT` when it changed since
 */
export const assertFresh = (task, seen) => {
  if (task.revision !== seen) {
    throw conflict(CHANGED);
  }
};

/**
 * @param {TaskDeps} deps - The Git hosts
 * @param {Project} project - The task's project, the only one an issue may be in
 * @param {string | null | undefined} reference - `#12` or its address
 * @returns {Promise<TaskIssue | null>} The issue, without its title
 */
const issueOf = async ({ issues }, project, reference) => {
  if (!reference) {
    return null;
  }

  const {
    issues: [item],
  } = await issues.resolve({ issues: [reference] }, project, {
    scope: [project.id],
  });

  if (item?.kind !== 'issue') {
    throw invalid(`${reference} is no issue`);
  }

  return { url: item.url, key: item.key, path: item.path };
};

/**
 * @param {TaskDeps} deps - The Git hosts
 * @param {Project} project - The task's project
 * @param {string | null | undefined} reference - The issue asked for, null to
 * remove it
 * @returns {Promise<TaskIssue | null | undefined>} Undefined to leave it
 */
const newIssue = async (deps, project, reference) => {
  if (reference === undefined) {
    return undefined;
  }

  return issueOf(deps, project, reference);
};

/**
 * @param {TaskDeps} deps - The people
 * @param {string | null | undefined} id - Who is to do a task
 * @param {TaskWriter} writer - Who says so
 * @returns {Promise<string | null | undefined>} Their id, whether given by
 * name or id
 */
const assignee = async ({ people }, id, writer) => {
  if (id === undefined) {
    return undefined;
  }

  if (!writer.steer) {
    throw forbidden('Only somebody who may steer work here can assign a task');
  }

  if (id === null) {
    return null;
  }

  const known = await people.get(id);

  return known.id;
};

/**
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {string} project - Its id
 * @param {TaskIssue | null} linked - The issue of the task being written
 * @returns {Promise<void>}
 */
const assertIssueFree = async ({ store }, project, linked) => {
  if (!linked) {
    return;
  }

  const other = await store.get(
    'SELECT title FROM tasks WHERE project_id = ? AND issue_url = ?',
    [project, linked.url]
  );

  if (other) {
    throw conflict(`This issue has a task already: ${other.title}`);
  }
};

/**
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {string} project - Its id
 * @returns {Promise<number>} The place after the last task
 */
const nextRank = async ({ store }, project) => {
  const row = await store.get(
    `SELECT MAX(rank) AS last,
       SUM(CASE WHEN stage = 'open' THEN 1 ELSE 0 END) AS open
     FROM tasks WHERE project_id = ?`,
    [project]
  );

  if (Number(row?.open ?? 0) >= OPEN_TASKS_MAX) {
    throw conflict(`A project can have ${OPEN_TASKS_MAX} open tasks`);
  }

  return Number(row?.last ?? 0) + 1;
};

/**
 * Stores a new task at the end of its project's list.
 *
 * @param {TaskDeps} deps - The store
 * @param {{ project: string, title: string, body: string, person?: string | null, issue: TaskIssue | null, fromIssue?: boolean }} task
 * - What it says
 * @param {TaskWriter} writer - Who adds it
 * @returns {Promise<PlannedTask>} The stored task
 */
export const insert = async (deps, task, writer) => {
  const { project, title: name, body: text, person: who, issue: linked } = task;
  const id = newId(ID_PREFIX.task);
  const now = deps.clock.now();

  return deps.tx.run(async () => {
    await lockProject(deps, project);
    const rank = await nextRank(deps, project);
    await assertIssueFree(deps, project, linked);
    await deps.store.run(
      `INSERT INTO tasks (id, project_id, title, body, rank, person_id, issue,
         issue_url, writers, created_by, created_at, updated_at, from_issue,
         startable, state_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        project,
        name,
        text,
        rank,
        who ?? null,
        linked && toJson(linked),
        linked?.url ?? null,
        toJson(writer.personId ? [writer.personId] : []),
        writer.by,
        now,
        now,
        task.fromIssue ? 1 : 0,
        who ? 0 : 1,
        now,
      ]
    );

    return findTask(deps, id);
  });
};

/**
 * Adds a task somebody wrote.
 *
 * @param {TaskDeps} deps - The store, projects, issues and people
 * @param {z.input<typeof taskInput>} input - The task
 * @param {TaskWriter} writer - Who writes it
 * @returns {Promise<PlannedTask>} The stored task
 */
export const add = async (deps, input, writer) => {
  const data = parseInput(taskInput, input, 'task');
  const project = await deps.projects.get(data.project);
  const linked = await issueOf(deps, project, data.issue);
  const who = await assignee(deps, data.person, writer);

  return insert(
    deps,
    {
      project: project.id,
      title: data.title,
      body: data.body,
      person: who,
      issue: linked,
    },
    writer
  );
};

/**
 * Whoever may steer work changes every task. Others change and leave out their
 * own until it is started, and whoever a task is assigned to says it is done.
 *
 * @param {PlannedTask} task - The task
 * @param {Record<string, unknown>} patch - What changes
 * @param {TaskWriter} writer - Who changes it
 * @returns {void}
 * @throws `E_FORBIDDEN`
 */
const assertMayChange = (task, patch, writer) => {
  const marksOwnWork =
    task.personId !== null &&
    task.personId === writer.personId &&
    patch.stage === 'done' &&
    Object.keys(patch).length === 1;
  const ownUnstarted =
    task.createdBy === writer.by &&
    !task.jobId &&
    task.stage !== 'done' &&
    patch.stage !== 'done';

  if (!writer.steer && !marksOwnWork && !ownUnstarted) {
    throw forbidden('Only somebody who may steer work here can change this');
  }
};

/**
 * @param {TaskDeps} deps - The transaction
 * @param {PlannedTask} task - The task
 * @param {PlannedTask['stage']} stage - Where it goes
 * @returns {Promise<void>}
 * @throws `E_CONFLICT` when it is to be closed while a job works on it
 */
const assertMayClose = async ({ store }, task, stage) => {
  if (stage === 'open') {
    return;
  }

  const states = ['queued', ...ACTIVE_STATES].map(state => `'${state}'`);
  const busy = await store.get(
    `SELECT id FROM jobs WHERE task_id = ? AND state IN (${states}) LIMIT 1`,
    [task.id]
  );

  if (busy) {
    throw conflict(
      'A job still works on this task. Cancel or unlink it first.'
    );
  }
};

/**
 * @param {PlannedTask & { writers: string[] }} task - The stored task
 * @param {boolean} wrote - Whether their words are now in it
 * @param {TaskWriter} writer - Who changes it
 * @returns {string} Everybody whose words it has, as stored
 */
const writersAfter = (task, wrote, writer) => {
  const writers = new Set(task.writers);

  if (wrote && writer.personId) {
    writers.add(writer.personId);
  }

  return toJson([...writers]);
};

/**
 * The linked jobs of a task that is opened again leave it, or their landed work
 * would make it done at once. This runs before the project's row is held:
 * whoever changes a job takes its row first. A refused change undoes it. It
 * unlinks, so it takes the right to steer, also for one's own task.
 *
 * @param {TaskDeps} deps - The transaction
 * @param {string} id - The task
 * @param {PlannedTask['stage'] | undefined} stage - Where it goes
 * @param {TaskWriter} writer - Who sends it there
 * @returns {Promise<void>}
 * @throws `E_FORBIDDEN`
 */
const unlinkToReopen = async ({ store }, id, stage, writer) => {
  if (stage !== 'open') {
    return;
  }

  const { changes } = await store.run(
    `UPDATE jobs SET task_id = NULL, task_linked = 0
     WHERE task_id = ? AND task_linked = 1 AND EXISTS
       (SELECT 1 FROM tasks WHERE tasks.id = jobs.task_id AND stage <> 'open')`,
    [id]
  );

  if (changes && !writer.steer) {
    throw forbidden(
      'This task has linked jobs, so only somebody who may steer work here can open it again'
    );
  }
};

/**
 * A task that is opened again starts over, at the end of its list: others may
 * have its old place by now.
 *
 * @param {TaskDeps} deps - The transaction, with the project locked
 * @param {PlannedTask} task - The stored task
 * @param {PlannedTask['stage'] | undefined} stage - Where it goes
 * @returns {Promise<{ job_id: null, rank: number } | null>} What opening it
 * again sets besides the stage
 * @throws `E_CONFLICT` when the project has its most open tasks
 */
const startOver = async (deps, task, stage) => {
  if (stage !== 'open' || task.stage === 'open') {
    return null;
  }

  const rank = await nextRank(deps, task.projectId);

  return { job_id: null, rank };
};

/**
 * @param {PlannedTask['stage']} stage - Where it goes
 * @param {TaskWriter} writer - Who sends it there
 * @returns {Record<string, string | null>} The columns to set
 */
const stageColumns = (stage, writer) => ({
  stage,
  done_by: stage === 'done' ? writer.by : null,
});

/**
 * @param {PlannedTask & { writers: string[] }} task - The stored task
 * @param {{ title?: string, body?: string, person?: string | null, stage?: PlannedTask['stage'] }} patch
 * - What changes
 * @param {{ linked: TaskIssue | null | undefined, writer: TaskWriter }} context
 * - The new issue, if it changes, and who changes it
 * @returns {Record<string, string | null>} The columns to set
 */
const changedColumns = (task, patch, { linked, writer }) => {
  const { title: name, body: text, person: who, stage } = patch;
  // Saving a form that changed no words makes nobody a writer of them.
  const wrote = [
    [name, task.title],
    [text, task.body],
    [linked && linked.url, task.issue?.url ?? null],
  ].some(([next, known]) => next !== undefined && next !== known);

  return {
    ...(name !== undefined && { title: name }),
    ...(text !== undefined && { body: text }),
    ...(who !== undefined && { person_id: who }),
    ...(linked !== undefined && {
      issue: linked && toJson(linked),
      issue_url: linked?.url ?? null,
    }),
    ...(stage && stageColumns(stage, writer)),
    writers: writersAfter(task, wrote, writer),
  };
};

/**
 * @param {PlannedTask} task - The stored task
 * @param {TaskIssue | null | undefined} linked - The new issue, if it changes
 * @returns {void}
 * @throws `E_INVALID`
 */
const assertKeepsIssue = ({ fromIssue, issue: known }, linked) => {
  if (fromIssue && linked !== undefined && linked?.url !== known?.url) {
    throw invalid('This task was added from its issue. Leave it out instead.');
  }
};

/**
 * Changes a task, unless it changed since the writer read it.
 *
 * @param {TaskDeps} deps - The store, projects, issues and people
 * @param {{ id: string, input: z.input<typeof taskPatch> }} change - The task
 * and what changes
 * @param {TaskWriter} writer - Who changes it
 * @returns {Promise<PlannedTask>} The changed task
 */
export const update = async (deps, { id, input }, writer) => {
  const { revision: seen, ...patch } = parseInput(taskPatch, input, 'task');
  const known = await findTask(deps, id);
  const project = await deps.projects.get(known.projectId);
  const linked = await newIssue(deps, project, patch.issue);
  const who = await assignee(deps, patch.person, writer);
  const resolved = { ...patch, ...(who !== undefined && { person: who }) };

  return deps.tx.run(async () => {
    await unlinkToReopen(deps, id, patch.stage, writer);
    await lockProject(deps, project.id);
    const task = await findTask(deps, id, { lock: true });
    assertFresh(task, seen);
    assertMayChange(task, resolved, writer);
    assertKeepsIssue(task, linked);

    if (patch.stage) {
      await assertMayClose(deps, task, patch.stage);
    }

    if (linked && linked.url !== task.issue?.url) {
      await assertIssueFree(deps, project.id, linked);
    }

    const again = await startOver(deps, task, patch.stage);
    const { set, params } = assignments({
      ...changedColumns(task, resolved, { linked, writer }),
      ...again,
    });
    await deps.store.run(
      `UPDATE tasks SET ${set}, revision = revision + 1, updated_at = ? WHERE id = ?`,
      [...params, deps.clock.now(), id]
    );
    await refresh(deps, id);

    return findTask(deps, id);
  });
};

/**
 * @param {string[]} order - The open tasks of a project
 * @param {string} id - One of them
 * @param {z.output<typeof taskMove>} move - Where it goes
 * @returns {string[]} The tasks with it there
 * @throws `E_CONFLICT` when the task named beside it is none of the others
 */
const reordered = (order, id, { to, before, after }) => {
  const at = order.indexOf(id);
  const rest = order.toSpliced(at, 1);

  if (to) {
    const target = {
      top: 0,
      up: Math.max(0, at - 1),
      down: Math.min(order.length - 1, at + 1),
    };

    return rest.toSpliced(target[to], 0, id);
  }

  const beside = rest.indexOf(/** @type {string} */ (before ?? after));

  if (beside === -1) {
    throw conflict('A task moves beside another open task of its project');
  }

  return rest.toSpliced(before ? beside : beside + 1, 0, id);
};

/**
 * Moves an open task within its project's list.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The task
 * @param {z.input<typeof taskMove>} input - Where to
 * @returns {Promise<PlannedTask>} The task
 */
export const move = async (deps, id, input) => {
  const where = parseInput(taskMove, input, 'move');
  const { projectId } = await findTask(deps, id);

  return deps.tx.run(async () => {
    await lockProject(deps, projectId);
    const rows = await deps.store.all(
      `SELECT id, rank FROM tasks WHERE project_id = ? AND stage = 'open'
       ORDER BY rank, id`,
      [projectId]
    );
    const known = rows.map(row => String(row.id));

    if (!known.includes(id)) {
      throw conflict('Only open tasks have a place in the order');
    }

    const order = reordered(known, id, where);
    const ranks = new Map(rows.map(row => [String(row.id), Number(row.rank)]));

    for (const [index, task] of order.entries()) {
      if (ranks.get(task) !== index + 1) {
        await deps.store.run('UPDATE tasks SET rank = ? WHERE id = ?', [
          index + 1,
          task,
        ]);
      }
    }

    return findTask(deps, id);
  });
};
