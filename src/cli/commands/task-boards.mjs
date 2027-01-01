/** Boards of tasks, from the command line. */

import { invalid } from '#core/errors.mjs';
import { findByIdOrName } from '#core/ids.mjs';
import {
  BOARD_LAYOUTS,
  BOARD_MEMBERSHIPS,
  BOARD_STATES,
  TASK_SORTS,
} from '#services/constants.mjs';

import { choice, collect, enc, examples, intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';
import { fetchProjectNames } from '../jobs.mjs';

/** @import { Command } from 'commander' */
/** @import { Column, CommandContext, Io } from '../types.d.ts' */

const PATH = '/tasks/boards';

/**
 * @param {any[]} columns - The columns of a board
 * @returns {string} Their names, with what each holds
 */
const columnsCell = columns =>
  columns
    .map(({ name, states }) =>
      states.length ? `${name}=${states.join(',')}` : name
    )
    .join('; ');

/** @type {Column[]} */
const BOARD_COLUMNS = [
  { key: 'id' },
  { key: 'name', max: 30 },
  {
    key: 'shared',
    /**
     * @param {any} row - A board
     * @returns {string} The cell
     */
    get: row => (row.shared ? 'shared' : 'private'),
  },
  { key: 'tasks', from: 'membership' },
  { key: 'projects', from: 'projectNames', max: 40 },
  { key: 'layout' },
  {
    key: 'columns',
    /**
     * @param {any} row - A board
     * @returns {string} The cell
     */
    get: row => columnsCell(row.columns),
    max: 80,
  },
];

/** @type {Column[]} */
const CARD_COLUMNS = [
  { key: 'id' },
  { key: 'column', max: 20 },
  { key: 'project', from: 'projectName', max: 30 },
  {
    key: 'state',
    /**
     * @param {any} row - A task
     * @returns {string} The cell
     */
    get: row => row.state.replaceAll('-', ' '),
  },
  { key: 'title', max: 60 },
];

/**
 * @param {CommandContext} ctx - The command context
 * @param {any} body - What is printed as JSON
 * @param {any[]} boards - The rows
 * @returns {Promise<void>}
 */
const printBoards = async (ctx, body, boards) => {
  const client = await ctx.client();
  const names = await fetchProjectNames(client);

  ctx.out.result(body, () =>
    ctx.out.table(
      boards.map(board => ({
        ...board,
        projectNames: board.projects
          ? board.projects
              .map((/** @type {string} */ id) => names.get(id) ?? id)
              .join(', ')
          : 'all',
      })),
      BOARD_COLUMNS,
      { empty: 'no boards' }
    )
  );
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - A board by id or name
 * @returns {Promise<any>} The board
 */
const boardOf = async (ctx, reference) => {
  const client = await ctx.client();
  const listed = await client.get(PATH);
  const board = findByIdOrName(listed.boards, reference, 'board');

  if (!board) {
    throw invalid(`no board ${reference}`);
  }

  return board;
};

/**
 * @param {string} value - `Name`, or `Name=state,state`
 * @returns {{ name: string, states: string[] }} The column
 */
const columnSpec = value => {
  const at = value.lastIndexOf('=');

  if (at === -1) {
    return { name: value.trim(), states: [] };
  }

  const states = value
    .slice(at + 1)
    .split(',')
    .map(state => state.trim())
    .filter(Boolean)
    .map(state => choice(BOARD_STATES, 'state')(state));

  return { name: value.slice(0, at).trim(), states };
};

/**
 * @param {Record<string, any>} opts - The options of `add` or `set`
 * @param {any} [board] - The board being changed
 * @returns {Record<string, unknown> | undefined} What narrows it, if the
 * options say
 */
const filterOf = ({ person, words }, board) => {
  if (person === undefined && words === undefined) {
    return undefined;
  }

  const filter = { ...board?.filter };

  if (person !== undefined) {
    filter.person = person || undefined;
  }

  if (words !== undefined) {
    filter.q = words || undefined;
  }

  return filter;
};

/**
 * @param {Record<string, any>} opts - The options of `add` or `set`
 * @param {any} [board] - The board being changed, whose columns keep their ids
 * @returns {Record<string, unknown>} What they say of a board
 */
const fieldsOf = (opts, board) => {
  const { tasks, layout, project, allProjects } = opts;

  if (allProjects && project) {
    throw invalid('choose one of --project and --all-projects');
  }

  if (opts.shared && opts.private) {
    throw invalid('choose one of --shared and --private');
  }

  const columns = opts.column
    ?.map(columnSpec)
    .map((/** @type {{ name: string, states: string[] }} */ column) => ({
      ...column,
      id: board?.columns.find(
        (/** @type {{ name: string }} */ known) => known.name === column.name
      )?.id,
    }));

  return Object.fromEntries(
    Object.entries({
      name: opts.name,
      shared: opts.shared || (opts.private ? false : undefined),
      membership: tasks,
      projects: allProjects ? null : project,
      filter: filterOf(opts, board),
      columns,
      layout,
    }).filter(([, value]) => value !== undefined)
  );
};

/**
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<void>}
 */
const listBoards = async ctx => {
  const client = await ctx.client();
  const body = await client.get(PATH);

  await printBoards(ctx, body, body.boards);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} name - The new board
 * @returns {Promise<void>}
 */
const addBoard = async (ctx, name) => {
  const fields = fieldsOf(ctx.opts);
  const client = await ctx.client();
  const body = await client.post(PATH, { ...fields, name });

  await printBoards(ctx, body, [body.board]);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @returns {Promise<void>}
 */
const setBoard = async (ctx, reference) => {
  const board = await boardOf(ctx, reference);
  const fields = fieldsOf(ctx.opts, board);

  if (Object.keys(fields).length === 0) {
    throw invalid('say what to change');
  }

  const client = await ctx.client();
  const body = await client.patch(`${PATH}/${enc(board.id)}`, {
    revision: board.revision,
    ...fields,
  });

  await printBoards(ctx, body, [body.board]);
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @returns {Promise<void>}
 */
const removeBoard = async (ctx, reference) => {
  const board = await boardOf(ctx, reference);
  const client = await ctx.client();
  const body = await client.delete(`${PATH}/${enc(board.id)}`);

  ctx.out.result(body, () => ctx.out.success(`deleted ${board.name}`));
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @returns {Promise<void>}
 */
const showBoard = async (ctx, reference) => {
  const board = await boardOf(ctx, reference);
  const { column, byColumn, search, project, sort, offset, limit } = ctx.opts;
  const chosen =
    column === undefined
      ? undefined
      : findByIdOrName(board.columns, column, 'column');

  if (column !== undefined && !chosen) {
    throw invalid(`no column ${column}`);
  }

  const client = await ctx.client();
  const body = await client.get(`${PATH}/${enc(board.id)}/tasks`, {
    view: byColumn ? 'board' : undefined,
    column: chosen?.id,
    q: search,
    project,
    sort,
    offset,
    limit,
  });
  const names = await fetchProjectNames(client);
  const columns = new Map(
    board.columns.map((/** @type {any} */ item) => [item.id, item.name])
  );

  ctx.out.result(body, data => {
    ctx.out.table(
      data.tasks.map((/** @type {any} */ task) => ({
        ...task,
        column: columns.get(task.columnId) ?? '',
        projectName: names.get(task.projectId) ?? task.projectId,
      })),
      CARD_COLUMNS,
      { empty: 'no tasks on this board' }
    );
    const counts = data.columns
      .map((/** @type {any} */ item) => `${item.name} ${item.total}`)
      .join(', ');
    ctx.out.line(ctx.out.style('dim', counts));

    if (data.unplaced) {
      ctx.out.warn(`${data.unplaced} open tasks are in no column`);
    }
  });
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @returns {Promise<void>}
 */
const listCandidates = async (ctx, reference) => {
  const board = await boardOf(ctx, reference);
  const client = await ctx.client();
  const body = await client.get(`${PATH}/${enc(board.id)}/candidates`, {
    q: ctx.opts.search,
    page: ctx.opts.page,
  });

  ctx.out.result(body, data => {
    ctx.out.table(data.tasks, [{ key: 'id' }, { key: 'title', max: 80 }], {
      empty: 'no tasks to add',
    });

    if (data.more) {
      ctx.out.line(ctx.out.style('dim', `more: --page ${data.page + 1}`));
    }
  });
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @param {string} task - A task
 * @returns {Promise<void>}
 */
const putTask = async (ctx, reference, task) => {
  const board = await boardOf(ctx, reference);
  const client = await ctx.client();
  const body = await client.post(`${PATH}/${enc(board.id)}/tasks`, { task });

  ctx.out.result(body, () => ctx.out.success(`added to ${board.name}`));
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @param {string} task - A task
 * @returns {Promise<void>}
 */
const takeTask = async (ctx, reference, task) => {
  const board = await boardOf(ctx, reference);
  const client = await ctx.client();
  const body = await client.delete(
    `${PATH}/${enc(board.id)}/tasks/${enc(task)}`
  );

  ctx.out.result(body, () => ctx.out.success(`taken off ${board.name}`));
};

/**
 * @param {CommandContext} ctx - The command context
 * @param {string} reference - The board
 * @param {string} task - A task
 * @param {string} column - A column by id or name
 * @returns {Promise<void>}
 */
const moveCard = async (ctx, reference, task, column) => {
  const board = await boardOf(ctx, reference);
  const chosen = findByIdOrName(board.columns, column, 'column');

  if (!chosen) {
    throw invalid(`no column ${column}`);
  }

  const client = await ctx.client();
  const body = await client.post(
    `${PATH}/${enc(board.id)}/tasks/${enc(task)}/move`,
    { column: chosen.id }
  );

  ctx.out.result(body, () => ctx.out.success(`moved to ${chosen.name}`));
};

/**
 * @param {Command} command - `add` or `set`
 * @returns {Command} It, with what a board says
 */
const boardOptions = command =>
  command
    .option(
      '--tasks <which>',
      'matching (what the filter finds) or added (what you add)',
      choice(BOARD_MEMBERSHIPS, 'tasks')
    )
    .option('--project <name>', 'a project of the board, repeatable', collect)
    .option('--person <who>', "me, nobody or a person, or '' for anybody")
    .option('--words <text>', "only titles and texts with this, or '' for all")
    .option(
      '--column <spec>',
      `Name or Name=state,state, repeatable; states: ${BOARD_STATES.join(', ')}`,
      collect
    )
    .option(
      '--layout <layout>',
      `opens as: ${BOARD_LAYOUTS.join(' or ')}`,
      choice(BOARD_LAYOUTS, 'layout')
    )
    .option('--shared', 'let everybody who reads its projects see it');

/**
 * Adds the commands that read and fill a board.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} boards - The `tasks boards` command
 * @returns {void}
 */
const registerBoardCardCommands = (io, boards) => {
  const show = boards
    .command('show')
    .argument('<board>', 'its id or name')
    .option('--column <name>', 'only this column')
    .option('--by-column', 'the first tasks of every column')
    .option('--search <text>', 'search titles and texts')
    .option('--project <name>', 'only tasks of this project')
    .option('--sort <by>', TASK_SORTS.join(', '), choice(TASK_SORTS, 'sort'))
    .option(
      '--limit <n>',
      'how many (default 25)',
      intArg({ min: 1, max: 100 })
    )
    .option('--offset <n>', 'skip tasks', intArg({ min: 0 }))
    .description('list the tasks of a board');
  bind(io, clientOptions(show), showBoard);

  const candidates = boards
    .command('candidates')
    .argument('<board>', 'its id or name')
    .option('--search <text>', 'search titles and texts')
    .option('--page <n>', 'a later page', intArg({ min: 1 }))
    .description('list the tasks that can be added to a board');
  bind(io, clientOptions(candidates), listCandidates);

  const put = boards
    .command('put')
    .argument('<board>', 'its id or name')
    .argument('<task>', 'the task, from tasks planned')
    .description('add a task to a board you fill by hand');
  bind(io, clientOptions(put), putTask);

  const take = boards
    .command('take')
    .argument('<board>', 'its id or name')
    .argument('<task>', 'the task')
    .description('take a task off a board');
  bind(io, clientOptions(take), takeTask);

  const move = boards
    .command('move')
    .argument('<board>', 'its id or name')
    .argument('<task>', 'a task nobody started')
    .argument('<column>', 'a column that holds no state, by id or name')
    .description('put a card in another column');
  bind(io, clientOptions(move), moveCard);
};

/**
 * Adds the `tasks boards` commands.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} tasks - The `tasks` command
 * @returns {void}
 */
export const registerTaskBoardCommands = (io, tasks) => {
  const boards = tasks
    .command('boards')
    .description('boards of tasks, each with its own filter and columns');
  const ls = boards
    .command('ls', { isDefault: true })
    .alias('list')
    .description('list the boards you see');
  bind(io, clientOptions(ls), listBoards);

  const add = boards
    .command('add')
    .argument('<name>', 'its name')
    .description('make a board');
  boardOptions(add);
  examples(add, [
    "vespiary tasks boards add 'Release' --project web --shared",
    "vespiary tasks boards add 'Mine' --person me --column Later --column 'Doing=queued,running'",
  ]);
  bind(io, clientOptions(add), addBoard);

  const set = boards
    .command('set')
    .argument('<board>', 'its id or name')
    .option('--name <name>', 'a new name')
    .option('--private', 'make a shared board yours alone again')
    .option('--all-projects', 'no projects named, for a private board')
    .description('change a board');
  boardOptions(set);
  bind(io, clientOptions(set), setBoard);

  const rm = boards
    .command('rm')
    .argument('<board>', 'its id or name')
    .description('delete a board, and no task');
  bind(io, clientOptions(rm), removeBoard);

  registerBoardCardCommands(io, boards);
};
