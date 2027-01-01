/** Goals people write: their tasks, Start and pause. */

import { z } from 'zod';

import { ID_PREFIX } from '#core/constants.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { showUnseen } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';
import { toJson } from '#store/columns.mjs';
import { assignments, inProjects, sqlList, whereClause } from '#store/sql.mjs';

import { lockProject } from '../queue/rows.mjs';
import { GOALS_MAX, GOAL_BODY_MAX } from '../task-goal-constants.mjs';
import { FROM_ISSUE, holdOf, neededBy, unmet } from './goal-holds.mjs';
import { findGoal, goalTaskRows, goalTasks, toGoal } from './goal-rows.mjs';
import { isStarted } from './goal-write.mjs';
import { landingRefusal } from './landing.mjs';
import { toTask } from './rows.mjs';
import { listed } from './views.mjs';
import { digestOf, wordsDigest } from './vouch.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import { StoredGoal } from './goal-rows.mjs' */
/** @import { Actor } from '../types.d.ts' */
/** @import { GoalDetail, GoalPage, GoalQuery, GoalStartPreview, GoalView, TaskDeps, TaskGoal, TaskWriter } from './types.d.ts' */

const CHANGED = 'This goal changed meanwhile. Read it again.';
const REWRITTEN =
  'Its title or text changed. Resume it, which shows what it says now.';
const title = z.string().trim().min(1).max(200);
const body = z.string().max(GOAL_BODY_MAX);

export const goalInput = z.strictObject({
  project: z.string().min(1),
  title,
  body: body.default(''),
});

export const goalPatch = z
  .strictObject({
    revision: z.number().int().min(1),
    title: title.optional(),
    body: body.optional(),
  })
  .refine(patch => Object.keys(patch).length > 1, 'Nothing to change');

export const goalStart = z.strictObject({ plan: z.string().min(1).max(64) });

export const goalsQuery = z.strictObject({
  project: z.string().min(1).optional(),
  state: z.enum(['open', 'done']).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** Running ones first, as they are what somebody looks for. */
const ORDER = `CASE stage WHEN 'open' THEN 0 WHEN 'paused' THEN 1
  WHEN 'draft' THEN 2 ELSE 3 END, created_at DESC, id`;

const ACTIVE = new Set(['queued', 'running', 'review', 'landing', 'done']);

/**
 * @param {StoredGoal} goal - A stored goal
 * @returns {TaskGoal} It as anybody who reads its project sees it
 */
const shownGoal = ({
  writers: _writers,
  taskCount: _taskCount,
  startedBy: _startedBy,
  startedToken: _startedToken,
  ...goal
}) => goal;

/**
 * @param {Row[]} rows - How many tasks each goal has by stage and state
 * @param {string} id - A goal
 * @returns {Pick<GoalView, 'total' | 'done' | 'running' | 'needsYou' | 'leftOut'>}
 * Its numbers
 */
const numbersOf = (rows, id) => {
  const own = rows.filter(row => row.goal_id === id);
  /**
   * @param {(row: Row) => boolean} keep - Which of them
   * @returns {number} How many tasks they are
   */
  const sum = keep =>
    own.filter(keep).reduce((total, row) => total + Number(row.n), 0);

  return {
    total: sum(row => row.stage !== 'dropped'),
    done: sum(row => row.stage === 'done'),
    running: sum(row => row.stage === 'open' && ACTIVE.has(String(row.state))),
    needsYou: sum(row => row.stage === 'open' && row.state === 'needs-you'),
    leftOut: sum(row => row.stage === 'dropped'),
  };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {StoredGoal[]} goals - Goals
 * @returns {Promise<GoalView[]>} Each with its numbers, in one query
 */
const counted = async ({ store }, goals) => {
  if (goals.length === 0) {
    return [];
  }

  const ids = goals.map(goal => goal.id);
  const rows = await store.all(
    `SELECT goal_id, stage, state, COUNT(*) AS n FROM tasks
     WHERE goal_id IN ${sqlList(ids)} GROUP BY goal_id, stage, state`,
    ids
  );

  return goals.map(goal => ({
    ...shownGoal(goal),
    ...numbersOf(rows, goal.id),
  }));
};

/**
 * @param {TaskDeps} deps - The store
 * @param {GoalQuery} query - Readable projects
 * @returns {Promise<GoalPage['grouped']>} How many tasks are in a goal
 */
const groupedCounts = async ({ store }, { scope, project }) => {
  const { where, params } = whereClause([
    inProjects('project_id', scope),
    project ? ['project_id = ?', project] : null,
    ['goal_id IS NOT NULL'],
  ]);
  const rows = await store.all(
    `SELECT stage, COUNT(*) AS n FROM tasks ${where} GROUP BY stage`,
    params
  );
  /**
   * @param {string} stage - A stage
   * @returns {number} How many have it
   */
  const of = stage => Number(rows.find(row => row.stage === stage)?.n ?? 0);

  return { open: of('open'), done: of('done'), leftOut: of('dropped') };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {GoalQuery} query - Readable projects, whether the done ones are asked
 * for, and the page
 * @returns {Promise<GoalPage>} The goals, by default those not done
 */
export const listGoals = async (deps, query) => {
  const { scope, project, state = 'open', offset = 0, limit = 25 } = query;
  const conditions = [
    inProjects('project_id', scope),
    project
      ? /** @type {[string, SqlValue]} */ (['project_id = ?', project])
      : null,
  ];
  const { where, params } = whereClause(conditions);
  const stages = await deps.store.get(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN stage = 'done' THEN 1 ELSE 0 END) AS done
     FROM task_goals ${where}`,
    params
  );
  const finished = Number(stages?.done ?? 0);
  const total =
    state === 'done' ? finished : Number(stages?.total ?? 0) - finished;
  const page = whereClause([
    ...conditions,
    [state === 'done' ? "stage = 'done'" : "stage <> 'done'"],
  ]);
  const rows = await deps.store.all(
    `SELECT * FROM task_goals ${page.where} ORDER BY ${ORDER} LIMIT ? OFFSET ?`,
    [...page.params, limit, offset]
  );
  const goals = await counted(deps, rows.map(toGoal));
  const grouped = await groupedCounts(deps, query);

  return {
    goals,
    total,
    offset: Math.min(offset, total),
    finished,
    grouped,
  };
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {string} id - The goal
 * @returns {Promise<GoalDetail>} It, with its tasks and why each one waits
 */
export const viewGoal = async (deps, id) => {
  const goal = await findGoal(deps, id);
  const rows = await goalTaskRows(deps, id);
  const tasks = rows.map(toTask);
  const needed = await neededBy(deps, tasks);
  const views = await listed(deps, rows);
  const started = isStarted(goal);
  const [shown] = await counted(deps, [goal]);
  const own = new Set(tasks.map(task => task.id));

  return {
    .../** @type {GoalView} */ (shown),
    elsewhere: [...needed.values()].filter(task => !own.has(task.id)),
    tasks: views.map((view, index) => {
      const task = /** @type {ReturnType<typeof toTask>} */ (tasks[index]);
      const vouched = /** @type {string | null} */ (rows[index]?.vouched);
      const waits = holdOf({ ...task, vouched }, { started, needed });

      return {
        ...view,
        startable: view.startable && unmet(task, needed).length === 0,
        // A task with a job says itself how far it is.
        waits: view.state === 'todo' ? waits : null,
      };
    }),
  };
};

/**
 * Everything Start shows of a goal, as one digest: a Start is refused when any
 * of it changed.
 *
 * @param {StoredGoal} goal - The goal
 * @param {ReturnType<typeof toTask>[]} open - Its open tasks, in their order
 * @returns {string} The digest
 */
const planDigest = (goal, open) =>
  digestOf([
    goal.title,
    goal.body,
    [...goal.writers].toSorted(),
    open.map(task => [task.id, wordsDigest(task), task.personId, task.needs]),
  ]);

/**
 * @param {StoredGoal} goal - A goal
 * @param {unknown[]} open - Its open tasks
 * @returns {string | null} Why its state forbids Start
 */
const stateRefusal = ({ stage }, open) => {
  if (stage === 'open') {
    return 'This goal is running already.';
  }

  if (stage === 'done') {
    return 'This goal is done.';
  }

  return open.length === 0 ? 'Add a task to this goal first.' : null;
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {StoredGoal} goal - A goal
 * @param {unknown[]} open - Its open tasks
 * @returns {Promise<string | null>} Why it cannot be started
 */
const startRefusal = async (deps, goal, open) => {
  const refusal = stateRefusal(goal, open);

  if (refusal) {
    return refusal;
  }

  const project = await deps.projects.get(goal.projectId);

  return landingRefusal(deps, project);
};

/**
 * @param {ReturnType<typeof toTask>} task - An open task
 * @returns {string | null} Why Vespiary will not start it
 */
const noteOf = ({ personId, fromIssue }) => {
  if (personId) {
    return 'A person does it.';
  }

  return fromIssue ? FROM_ISSUE : null;
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {string} id - The goal
 * @returns {Promise<GoalStartPreview>} Its words and order, with what nobody
 * would see written out
 */
export const previewGoal = async (deps, id) => {
  const goal = await findGoal(deps, id);
  const tasks = await goalTasks(deps, id);
  const open = tasks.filter(task => task.stage === 'open');
  const needed = await neededBy(deps, open);
  const refusal = await startRefusal(deps, goal, open);

  return {
    plan: planDigest(goal, open),
    refusal,
    title: showUnseen(goal.title),
    body: showUnseen(goal.body),
    tasks: open.map(task => ({
      id: task.id,
      title: showUnseen(task.title),
      body: showUnseen(task.body),
      issue: task.issue && {
        key: task.issue.key,
        url: showUnseen(task.issue.url),
      },
      after: task.needs.flatMap(other => {
        const found = needed.get(other);

        return found && found.stage !== 'done' ? [showUnseen(found.title)] : [];
      }),
      note: noteOf(task),
    })),
  };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} goal - The goal being started
 * @param {ReturnType<typeof toTask>[]} open - Its open tasks, which Start showed
 * @returns {Promise<void>} Once each is vouched for as it is, and only their
 * issue links count as seen
 */
const vouch = async ({ store }, goal, open) => {
  await store.run('UPDATE tasks SET issue_seen = NULL WHERE goal_id = ?', [
    goal,
  ]);

  for (const task of open) {
    await store.run(
      'UPDATE tasks SET vouched = ?, issue_seen = ? WHERE id = ?',
      [wordsDigest(task), task.issue?.url ?? null, task.id]
    );
  }
};

/**
 * Starts or resumes a goal: Vespiary then starts its tasks for whoever did
 * this, who vouches for the words they were shown.
 *
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {{ id: string, input: z.input<typeof goalStart> }} request - The goal
 * and what was shown of it
 * @param {Pick<Actor, 'by' | 'tokenId'>} starter - Who starts it
 * @returns {Promise<void>}
 * @throws `E_CONFLICT`
 */
export const startGoal = async (deps, { id, input }, starter) => {
  const { plan } = parseInput(goalStart, input, 'start');
  const known = await findGoal(deps, id);
  const first = await goalTasks(deps, id);
  const refusal = await startRefusal(
    deps,
    known,
    first.filter(task => task.stage === 'open')
  );

  if (refusal) {
    throw conflict(refusal);
  }

  await deps.tx.run(async () => {
    await lockProject(deps, known.projectId);
    const goal = await findGoal(deps, id, { lock: true });
    const tasks = await goalTasks(deps, id);
    const open = tasks.filter(task => task.stage === 'open');

    if (stateRefusal(goal, open) || planDigest(goal, open) !== plan) {
      throw conflict(CHANGED);
    }

    await vouch(deps, id, open);
    const now = deps.clock.now();
    await deps.store.run(
      `UPDATE task_goals SET stage = 'open', reason = NULL, started_by = ?,
         started_token = ?, started_at = ?, revision = revision + 1,
         updated_at = ? WHERE id = ?`,
      [starter.by, starter.tokenId ?? null, now, now, id]
    );
    await deps.tx.changed('task');
  });
};

/**
 * Stops a goal from starting more tasks. Jobs at work go on.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The goal
 * @returns {Promise<void>}
 * @throws `E_CONFLICT` when it is not running
 */
export const pauseGoal = async (deps, id) => {
  const { changes } = await deps.store.run(
    `UPDATE task_goals SET stage = 'paused', reason = NULL,
       revision = revision + 1, updated_at = ? WHERE id = ? AND stage = 'open'`,
    [deps.clock.now(), id]
  );

  if (!changes) {
    throw conflict('This goal is not running');
  }
};

/**
 * @param {StoredGoal} goal - A goal
 * @param {TaskWriter} writer - Who changes or removes it
 * @returns {void}
 * @throws `E_FORBIDDEN` unless they may steer work, or it is their own draft
 */
const assertMayChange = (goal, writer) => {
  const ownDraft = goal.createdBy === writer.by && goal.stage === 'draft';

  if (!writer.steer && !ownDraft) {
    throw forbidden('Only somebody who may steer work here can change this');
  }
};

/**
 * @param {TaskDeps} deps - The store and projects
 * @param {z.input<typeof goalInput>} input - The goal
 * @param {TaskWriter} writer - Who writes it
 * @returns {Promise<TaskGoal>} The stored goal
 */
export const addGoal = async (deps, input, writer) => {
  const data = parseInput(goalInput, input, 'goal');
  const project = await deps.projects.get(data.project);
  const id = newId(ID_PREFIX.goal);
  const now = deps.clock.now();

  return deps.tx.run(async () => {
    await lockProject(deps, project.id);
    const row = await deps.store.get(
      `SELECT COUNT(*) AS n FROM task_goals
       WHERE project_id = ? AND stage <> 'done'`,
      [project.id]
    );

    if (Number(row?.n) >= GOALS_MAX) {
      throw conflict(`A project can have ${GOALS_MAX} goals that are not done`);
    }

    await deps.store.run(
      `INSERT INTO task_goals (id, project_id, title, body, writers,
         created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        project.id,
        data.title,
        data.body,
        toJson(writer.personId ? [writer.personId] : []),
        writer.by,
        now,
        now,
      ]
    );
    const goal = await findGoal(deps, id);

    return shownGoal(goal);
  });
};

/**
 * Changes the words of a goal, unless it changed since the writer read it. A
 * running one pauses, as its jobs would be told words that no Start showed.
 *
 * @param {TaskDeps} deps - The store
 * @param {{ id: string, input: z.input<typeof goalPatch> }} change - The goal
 * and what changes
 * @param {TaskWriter} writer - Who changes it
 * @returns {Promise<void>}
 */
export const updateGoal = async (deps, { id, input }, writer) => {
  const { revision, ...patch } = parseInput(goalPatch, input, 'goal');

  await deps.tx.run(async () => {
    const goal = await findGoal(deps, id, { lock: true });

    if (goal.revision !== revision) {
      throw conflict(CHANGED);
    }

    assertMayChange(goal, writer);
    const wrote = [
      [patch.title, goal.title],
      [patch.body, goal.body],
    ].some(([next, known]) => next !== undefined && next !== known);
    const pauses = wrote && goal.stage === 'open';
    const writers = new Set(goal.writers);

    if (wrote && writer.personId) {
      writers.add(writer.personId);
    }

    const { set, params } = assignments({
      ...patch,
      writers: toJson([...writers]),
      ...(pauses && { stage: 'paused', reason: REWRITTEN }),
    });
    await deps.store.run(
      `UPDATE task_goals SET ${set}, revision = revision + 1, updated_at = ?
       WHERE id = ?`,
      [...params, deps.clock.now(), id]
    );

    if (pauses) {
      await deps.tx.changed('task');
    }
  });
};

/**
 * Removes a goal. Its tasks stay, in no goal, and jobs at work go on.
 *
 * @param {TaskDeps} deps - The store
 * @param {string} id - The goal
 * @param {TaskWriter} writer - Who removes it
 * @returns {Promise<void>}
 */
export const removeGoal = async (deps, id, writer) => {
  const { projectId } = await findGoal(deps, id);

  await deps.tx.run(async () => {
    await lockProject(deps, projectId);
    const goal = await findGoal(deps, id, { lock: true });
    assertMayChange(goal, writer);
    await deps.store.run(
      `UPDATE tasks SET goal_id = NULL, needs = NULL, vouched = NULL,
         issue_seen = NULL WHERE goal_id = ?`,
      [id]
    );
    await deps.store.run('DELETE FROM task_goals WHERE id = ?', [id]);
  });
};
