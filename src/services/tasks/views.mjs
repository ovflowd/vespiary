/** Tasks as they are read: with how far they are, listed or as a board. */

import { neededBy, unmet } from './goal-holds.mjs';
import {
  columnHeads,
  findTask,
  openEnds,
  pageRows,
  stageCounts,
  stateCounts,
  toTask,
} from './rows.mjs';
import { runsOf, settled, standings, standsForItself } from './standing.mjs';

/** @import { Row } from '#store/types.d.ts' */
/** @import { Standing } from './standing.mjs' */
/** @import { TaskColumn, TaskDeps, TaskDetail, TaskPage, TaskProgress, TaskQuery, TaskView } from './types.d.ts' */

/**
 * The columns of the board, by the states of their tasks. An open task is
 * `done` until it is settled, and stays with the work in progress till then.
 */
const COLUMNS = /** @type {Record<TaskColumn, TaskProgress[]>} */ ({
  todo: ['todo'],
  active: ['queued', 'running', 'review', 'landing', 'done'],
  'needs-you': ['needs-you'],
});

/** What the stored stage alone can tell. */
const STAGES = /** @type {const} */ ({
  open: 'open',
  done: 'done',
  'left-out': 'dropped',
});

/** The jobs a single task names. */
const SHOWN_JOBS = 20;

/**
 * @param {TaskDeps} deps - The store
 * @param {ReturnType<typeof toTask>[]} tasks - Stored tasks
 * @param {(task: ReturnType<typeof toTask>, index: number) => Standing} standingOf
 * - How far each is
 * @param {Awaited<ReturnType<typeof neededBy>>} [prerequisites] - Dependencies already read
 * @returns {Promise<TaskView[]>} Each with that, and its place in its project
 */
const placed = async (deps, tasks, standingOf, prerequisites) => {
  const open = tasks.filter(task => task.stage === 'open');
  const needed = await (prerequisites ?? neededBy(deps, open));
  const ends = await openEnds(deps, [
    ...new Set(open.map(task => task.projectId)),
  ]);

  const links = await deps.issues.taskLinks(tasks);

  return tasks.map((stored, index) => {
    const { writers: _writers, rank, ...task } = stored;
    const end = task.stage === 'open' ? ends.get(task.projectId) : undefined;

    const standing = standingOf(stored, index);

    return {
      ...task,
      ...standing,
      issueLink: links[index],
      startable: standing.startable && unmet(task, needed).length === 0,
      first: end?.first === rank,
      last: end?.last === rank,
    };
  });
};

/**
 * An open task says how far it is with what was saved on it. A closed one needs
 * no saved state, and names the job it has now.
 *
 * @param {TaskDeps} deps - The store
 * @param {Row[]} rows - Stored tasks
 * @param {Awaited<ReturnType<typeof neededBy>>} [prerequisites] - Dependencies already read
 * @returns {Promise<TaskView[]>} Them as a list shows them
 */
export const listed = async (deps, rows, prerequisites) => {
  const tasks = rows.map(toTask);
  const runs = await runsOf(
    deps,
    tasks.filter(task => task.stage !== 'open')
  );

  return placed(
    deps,
    tasks,
    (task, index) => {
      if (task.stage !== 'open') {
        const own = runs.get(task.id) ?? [];
        const at = /** @type {NonNullable<ReturnType<typeof settled>>} */ (
          settled(task, own)
        );

        return { ...at, startable: false };
      }

      const row = /** @type {Row} */ (rows[index]);

      return {
        state: /** @type {TaskProgress} */ (row.state),
        reason: row.state_reason === null ? null : String(row.state_reason),
        workId: row.work_id === null ? null : String(row.work_id),
        // An older member may have given it to a person since.
        startable: Boolean(row.startable) && !task.personId,
      };
    },
    prerequisites
  );
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {ReturnType<typeof toTask>} task - A stored task
 * @returns {Promise<TaskView>} It, with how far its jobs say it is now
 */
const live = async (deps, task) => {
  const at = await standings(deps, [task]);
  const [shown] = await placed(
    deps,
    [task],
    () => /** @type {Standing} */ (at.get(task.id))
  );

  return /** @type {TaskView} */ (shown);
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects, filters and the sort
 * @returns {Promise<{ counts: Omit<TaskPage, 'tasks' | 'total' | 'offset' | 'columns'>, columns: Record<TaskColumn, number> }>}
 * How many tasks there are by stage, and in each column
 */
const countColumns = async (deps, query) => {
  const counts = await stageCounts(deps, query);
  const byState = await stateCounts(deps, query);
  const columns = /** @type {Record<TaskColumn, number>} */ (
    Object.fromEntries(
      Object.entries(COLUMNS).map(([id, states]) => [
        id,
        states.reduce((sum, state) => sum + (byState.get(state) ?? 0), 0),
      ])
    )
  );

  return { counts, columns };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects, filters and how many a column
 * shows
 * @returns {Promise<TaskPage>} The first tasks of each column, one after another
 */
const board = async (deps, query) => {
  const { counts, columns } = await countColumns(deps, query);
  const rows = await columnHeads(deps, query, COLUMNS);
  const found = await listed(
    deps,
    Object.values(COLUMNS).flatMap(states =>
      rows.filter(row =>
        states.includes(/** @type {TaskProgress} */ (row.state))
      )
    )
  );
  // A card shows no text, and a board has hundreds.
  const tasks = found.map(({ body: _body, ...card }) => card);

  return { tasks, total: counts.open, offset: 0, ...counts, columns };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery & { state: TaskColumn }} query - Filters and the page
 * @returns {Promise<TaskPage>} A page of one column's tasks
 */
const columnPage = async (deps, query) => {
  const { state, offset = 0, limit = 50 } = query;
  const { counts, columns } = await countColumns(deps, query);
  const { rows } = await pageRows(deps, {
    ...query,
    states: COLUMNS[state],
    offset,
    limit,
  });
  const tasks = await listed(deps, rows);
  const total = columns[state];

  return { tasks, total, offset: Math.min(offset, total), ...counts };
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {TaskQuery} query - Readable projects, filters and the page
 * @returns {Promise<TaskPage>} The tasks asked for
 */
export const list = async (deps, query) => {
  const { view, state, offset = 0, limit = 50 } = query;

  if (view === 'board') {
    return board(deps, query);
  }

  if (state && state in COLUMNS) {
    return columnPage(deps, {
      ...query,
      state: /** @type {TaskColumn} */ (state),
    });
  }

  const { rows, total, open, done, leftOut } = await pageRows(deps, {
    ...query,
    stage: state && STAGES[/** @type {keyof typeof STAGES} */ (state)],
    limit,
  });
  const tasks = await listed(deps, rows);

  return {
    tasks,
    total,
    offset: Math.min(offset, total),
    open,
    done,
    leftOut,
  };
};

/**
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {string} id - The task
 * @returns {Promise<TaskDetail>} It, with how far it is and its jobs
 */
export const view = async (deps, id) => {
  const task = await findTask(deps, id);
  const shown = await live(deps, task);
  const runs = await runsOf(deps, [task]);
  const own = (runs.get(id) ?? []).filter(standsForItself).toReversed();

  return {
    ...shown,
    jobs: own.slice(0, SHOWN_JOBS).map(job => ({
      id: String(job.id),
      title: String(job.title),
      state: String(job.state),
      linked: Boolean(job.task_linked),
    })),
    jobCount: own.length,
  };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {string} jobId - A job
 * @returns {Promise<(TaskView & { jobLinked: boolean }) | null>} The task the
 * job counts for, if it counts for one
 */
export const taskOfJob = async (deps, jobId) => {
  const row = await deps.store.get(
    `SELECT t.id FROM jobs JOIN tasks t ON t.id = jobs.task_id
     WHERE jobs.id = ?`,
    [jobId]
  );

  if (!row) {
    return null;
  }

  const task = await findTask(deps, String(row.id));
  const runs = await runsOf(deps, [task]);
  const job = (runs.get(task.id) ?? []).find(run => run.id === jobId);

  if (!job) {
    return null;
  }

  const shown = await live(deps, task);

  return { ...shown, jobLinked: Boolean(job.task_linked) };
};
