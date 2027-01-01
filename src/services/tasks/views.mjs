/** Tasks as they are read: with how far they are, listed or as a board. */

import { findTask, openEnds, pageRows, toTask } from './rows.mjs';
import { runsOf, standings, standsForItself } from './standing.mjs';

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
 * @param {TaskDeps} deps - The store, projects and settings
 * @param {ReturnType<typeof toTask>[]} tasks - Stored tasks
 * @returns {Promise<TaskView[]>} Each with how far it is
 */
const views = async (deps, tasks) => {
  const at = await standings(deps, tasks);
  const ends = await openEnds(deps);

  return tasks.map(({ writers: _writers, rank, ...task }) => {
    const end = task.stage === 'open' ? ends.get(task.projectId) : undefined;

    return {
      ...task,
      .../** @type {NonNullable<ReturnType<typeof at.get>>} */ (
        at.get(task.id)
      ),
      first: end?.first === rank,
      last: end?.last === rank,
    };
  });
};

/**
 * How far an open task is comes from its jobs, so all open ones are read to
 * tell them apart. A project has a limit of them.
 *
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects, filters and the sort
 * @returns {Promise<{ counts: Omit<TaskPage, 'tasks' | 'total' | 'offset'>, inColumn: (column: TaskColumn) => TaskView[] }>}
 * The open tasks by column, and how many tasks there are
 */
const openColumns = async (deps, query) => {
  const { rows, open, done, leftOut } = await pageRows(deps, {
    ...query,
    stage: 'open',
    limit: undefined,
  });
  const tasks = await views(deps, rows.map(toTask));

  /**
   * @param {TaskColumn} column - A column of the board
   * @returns {TaskView[]} Its tasks
   */
  const inColumn = column =>
    tasks.filter(task => COLUMNS[column].includes(task.state));

  return { counts: { open, done, leftOut }, inColumn };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery} query - Readable projects, filters and how many a column
 * shows
 * @returns {Promise<TaskPage>} The first tasks of each column, one after another
 */
const board = async (deps, query) => {
  const { limit = 20 } = query;
  const { counts, inColumn } = await openColumns(deps, query);
  const all = Object.keys(COLUMNS).map(id => {
    const column = /** @type {TaskColumn} */ (id);

    return [column, inColumn(column)];
  });
  const columns = /** @type {Record<TaskColumn, number>} */ (
    Object.fromEntries(all.map(([id, tasks]) => [id, tasks.length]))
  );
  // A card shows no text, and a board has hundreds.
  const tasks = all.flatMap(([, own]) =>
    /** @type {TaskView[]} */ (own)
      .slice(0, limit)
      .map(({ body: _body, ...card }) => card)
  );

  return { tasks, total: counts.open, offset: 0, ...counts, columns };
};

/**
 * @param {TaskDeps} deps - The store
 * @param {TaskQuery & { state: TaskColumn }} query - Filters and the page
 * @returns {Promise<TaskPage>} A page of one column's tasks
 */
const columnPage = async (deps, query) => {
  const { state, offset = 0, limit = 50 } = query;
  const { counts, inColumn } = await openColumns(deps, query);
  const found = inColumn(state);

  return {
    tasks: found.slice(offset, offset + limit),
    total: found.length,
    offset: Math.min(offset, found.length),
    ...counts,
  };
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
  const tasks = await views(deps, rows.map(toTask));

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
  const [shown] = await views(deps, [task]);
  const runs = await runsOf(deps, [task]);
  const own = (runs.get(id) ?? []).filter(standsForItself).toReversed();

  return {
    .../** @type {TaskView} */ (shown),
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

  const [shown] = await views(deps, [task]);

  return {
    .../** @type {TaskView} */ (shown),
    jobLinked: Boolean(job.task_linked),
  };
};
