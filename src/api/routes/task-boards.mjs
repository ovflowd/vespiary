/** Boards of tasks: make, change, read and fill them. */

import { z } from 'zod';

import { forbidden, invalid } from '#core/errors.mjs';
import { TASK_SORTS } from '#services/constants.mjs';
import { boardCandidates, boardPlace } from '#services/tasks/board-tasks.mjs';
import {
  assertUnchanged,
  boardInput,
  boardPatch,
} from '#services/tasks/boards.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import { assertMayIn, hasAction, isPerson } from '../auth/rights.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { MAX_ID_LENGTH } from '../constants.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { jobSearchQuery } from '../query-schemas.mjs';
import { idParams, validate } from '../validation.mjs';
import { assertWrites, projectOfTask } from './planned-tasks.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Board, BoardViewer } from '#services/tasks/types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

export const boardTasksQuery = z.strictObject({
  view: z.enum(['board']).optional(),
  preview: z
    .string()
    .max(8000)
    .describe(
      'JSON draft of membership, projects and filter, for board editors'
    )
    .optional(),
  column: z.string().min(1).max(MAX_ID_LENGTH).optional(),
  project: z.string().min(1).optional(),
  q: jobSearchQuery,
  sort: z.enum(TASK_SORTS).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const boardCard = z.strictObject({
  task: z.string().min(1).max(MAX_ID_LENGTH),
});

export const boardCardParams = idParams.extend({
  taskId: z.string().min(1).max(MAX_ID_LENGTH),
});

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @returns {Promise<BoardViewer>} Them, as the tasks service takes a reader
 */
const viewerOf = async (ctx, auth) => {
  const scope = await readScope(ctx.services, auth);

  return {
    by: auth.personId ? `person:${auth.personId}` : auth.actor,
    personId: auth.personId ?? null,
    scope,
    blind: auth.role === 'orchestrator',
  };
};

/**
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<(id: string) => Pick<Project, 'id' | 'name'>>} A project
 * by its id, also one that was deleted since a board named it
 */
const namedProjects = async ({ services }) => {
  const projects = await services.projects.list();
  const byId = new Map(projects.map(project => [project.id, project]));

  return id => byId.get(id) ?? { id, name: id };
};

/**
 * Sharing a board and changing a shared one takes the right to steer work in
 * each project it names.
 *
 * @param {Auth} auth - The caller
 * @param {Pick<Board, 'shared' | 'projects'>} board - The board
 * @param {(id: string) => Pick<Project, 'id' | 'name'>} project - A project
 * @returns {void}
 * @throws `E_FORBIDDEN`
 */
const assertSteersAll = (auth, { shared, projects }, project) => {
  for (const id of shared ? (projects ?? []) : []) {
    assertMayIn(auth, 'steer', project(id));
  }
};

/**
 * @param {Auth} auth - The caller, who sees the board
 * @param {Board} board - The board
 * @param {(id: string) => Pick<Project, 'id' | 'name'>} project - A project
 * @returns {boolean} Whether they may change it
 */
const editable = (auth, board, project) => {
  try {
    assertWrites(auth);
    assertSteersAll(auth, board, project);
  } catch {
    return false;
  }

  return isPerson(auth) ? hasAction(auth, 'request') : true;
};

/**
 * A board as its reader gets it. An orchestrator gets none of the words
 * somebody wrote: not the names, and not the words it is narrowed to.
 *
 * @param {Auth} auth - The caller
 * @param {BoardViewer} viewer - Them, with what they read
 * @param {Board} board - The board
 * @param {(id: string) => Pick<Project, 'id' | 'name'>} project - A project
 * @returns {Record<string, unknown>} The answer
 */
const answered = (auth, { by, scope, blind }, board, project) => {
  const { ownerId, projects, filter, columns, name, ...rest } = board;
  const { q: _q, ...narrowed } = filter;

  return {
    ...rest,
    name: blind ? '' : name,
    projects:
      projects && scope ? projects.filter(id => scope.includes(id)) : projects,
    filter: blind ? narrowed : filter,
    columns: blind ? columns.map(item => ({ ...item, name: '' })) : columns,
    mine: ownerId === by,
    editable: editable(auth, board, project),
  };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {Board} board - A board they see
 * @returns {Promise<{ board: Record<string, unknown> }>} It as they get it
 */
const shownBoard = async (ctx, auth, board) => {
  const viewer = await viewerOf(ctx, auth);
  const project = await namedProjects(ctx);

  return { board: answered(auth, viewer, board, project) };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The boards the caller sees
 */
const listBoards = async (ctx, request) => {
  const auth = authOf(request);
  const viewer = await viewerOf(ctx, auth);
  const boards = await ctx.services.tasks.boards(viewer);
  const project = await namedProjects(ctx);

  const counts = await ctx.services.tasks.boardWarnings(viewer, boards);
  return {
    boards: boards.map((board, index) => ({
      ...answered(auth, viewer, board, project),
      needsYou: counts[index],
    })),
  };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string} id - A board
 * @returns {Promise<{ auth: Auth, viewer: BoardViewer, board: Board }>} Who
 * asks and the board they see
 */
const reading = async (ctx, auth, id) => {
  const viewer = await viewerOf(ctx, auth);
  const board = await ctx.services.tasks.board(id, viewer);

  return { auth, viewer, board };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string} id - A board
 * @returns {ReturnType<typeof reading>} As `reading`, for somebody who may
 * change the board
 * @throws `E_FORBIDDEN`
 */
const writing = async (ctx, auth, id) => {
  assertWrites(auth);
  const read = await reading(ctx, auth, id);
  const project = await namedProjects(ctx);
  assertSteersAll(read.auth, read.board, project);

  return read;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string[] | null | undefined} asked - Projects by name or id
 * @returns {Promise<string[] | null | undefined>} Their ids, of those the
 * caller reads
 */
const projectIds = async (ctx, auth, asked) => {
  if (!asked) {
    return asked;
  }

  const ids = [];

  for (const name of asked) {
    const project = await visibleProject(ctx.services, auth, name);
    ids.push(project.id);
  }

  return ids;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} One board
 */
const getBoard = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const { auth, board } = await reading(ctx, authOf(request), id);

  return shownBoard(ctx, auth, board);
};

/**
 * Only a shared board is named in the audit log: a private one is its maker's
 * alone, also towards owners.
 *
 * @param {Pick<Board, 'shared' | 'name'>} board - The board
 * @returns {{ name?: string }} Its name, if the log may keep it
 */
const logged = ({ shared, name }) => (shared ? { name } : {});

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - For the 201
 * @returns {Promise<unknown>} The new board
 */
const addBoard = async (ctx, request, reply) => {
  const auth = authOf(request);
  assertWrites(auth);
  const body = validate(boardInput, request.body, 'body');
  const projects = await projectIds(ctx, auth, body.projects);
  const input = { ...body, projects: projects ?? null };
  const project = await namedProjects(ctx);
  assertSteersAll(auth, input, project);
  const viewer = await viewerOf(ctx, auth);
  const board = await ctx.services.tasks.addBoard(input, viewer);
  await audit(ctx.services, request, {
    action: 'task.board-add',
    target: board.id,
    data: { ...logged(board), shared: board.shared },
  });
  reply.code(201);

  return shownBoard(ctx, auth, board);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The changed board
 */
const updateBoard = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const { auth, viewer, board } = await writing(ctx, authOf(request), id);
  const body = validate(boardPatch, request.body, 'body');
  // The rights below are those of the board as read here, so the change is
  // of that one.
  assertUnchanged(board, body.revision);
  const projects = await projectIds(ctx, auth, body.projects);
  const input = { ...body, ...(projects !== undefined && { projects }) };
  const project = await namedProjects(ctx);
  assertSteersAll(auth, { ...board, ...input }, project);
  const changed = await ctx.services.tasks.updateBoard(
    { id: board.id, input },
    viewer
  );
  await audit(ctx.services, request, {
    action: 'task.board-update',
    target: board.id,
    data: {
      ...logged(changed),
      fields: Object.keys(body),
      shared: changed.shared,
    },
  });

  return shownBoard(ctx, auth, changed);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} Whether it is gone
 */
const removeBoard = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const read = await writing(ctx, authOf(request), id);
  const board = read.board;
  await ctx.services.tasks.removeBoard(board.id);
  await audit(ctx.services, request, {
    action: 'task.board-remove',
    target: board.id,
    data: { ...logged(board), shared: board.shared },
  });

  return { removed: true };
};

const previewFields = z.strictObject({
  membership: boardPatch.shape.membership,
  projects: boardPatch.shape.projects,
  filter: boardPatch.shape.filter,
});

/**
 * @param {RouteContext} ctx - Request services
 * @param {Auth} auth - Reader
 * @param {Board} board - Saved settings
 * @param {string} text - Unsaved filters
 * @returns {Promise<Board>} The board for this read only
 */
const previewOf = async (ctx, auth, board, text) => {
  const project = await namedProjects(ctx);
  if (!editable(auth, board, project)) {
    throw forbidden('You cannot edit this board');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid('Expected board filters as JSON');
  }
  const draft = validate(previewFields, raw, 'preview');
  const projects = await projectIds(ctx, auth, draft.projects);
  return {
    ...board,
    ...draft,
    projects: projects === undefined ? board.projects : projects,
  };
};

/**
 * Cards and counts are cut to what the caller reads, and an orchestrator gets
 * no titles or texts, as in the list of tasks.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The tasks of the board
 */
const listTasks = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const { auth, viewer, board } = await reading(ctx, authOf(request), id);
  const { preview, ...query } = validate(
    boardTasksQuery,
    request.query,
    'query'
  );
  let shown = board;
  if (preview !== undefined) {
    shown = await previewOf(ctx, auth, board, preview);
  }
  const blind = viewer.blind;
  let only;

  if (query.project) {
    only = await visibleProject(ctx.services, auth, query.project);
  }

  const page = await ctx.services.tasks.boardTasks(
    { board: shown, viewer },
    { ...query, project: only?.id, ...(blind && { sort: 'order' }) }
  );

  if (!blind) {
    return page;
  }

  return {
    ...page,
    columns: page.columns.map(item => ({ ...item, name: '' })),
    tasks: page.tasks.map(task => ({
      ...task,
      title: '',
      ...(task.body !== undefined && { body: '' }),
    })),
  };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} A page of tasks that could be added
 */
const listCandidates = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const { viewer, board } = await writing(ctx, authOf(request), id);
  const query = validate(boardCandidates, request.query, 'query');
  const page = await ctx.services.tasks.boardCandidates(
    { board, viewer },
    query
  );

  return page;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} Whether the task is on the board
 */
const putTask = async (ctx, request) => {
  const id = validate(idParams, request.params, 'params').id;
  const { auth, board } = await writing(ctx, authOf(request), id);
  const task = validate(boardCard, request.body, 'body').task;
  await projectOfTask(ctx, auth, task);
  await ctx.services.tasks.putOnBoard(board, task);
  const { title } = await ctx.services.tasks.find(task);
  await audit(ctx.services, request, {
    action: 'task.card-add',
    target: board.id,
    data: { ...logged(board), task: title, taskId: task },
  });

  return { added: true };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} Whether the task is off the board
 */
const takeTask = async (ctx, request) => {
  const { id, taskId } = validate(boardCardParams, request.params, 'params');
  const { auth, board } = await writing(ctx, authOf(request), id);
  await projectOfTask(ctx, auth, taskId);
  await ctx.services.tasks.takeOffBoard(board, taskId);
  const { title } = await ctx.services.tasks.find(taskId);
  await audit(ctx.services, request, {
    action: 'task.card-remove',
    target: board.id,
    data: { ...logged(board), task: title, taskId },
  });

  return { removed: true };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} Whether the card is in the column
 */
const moveCard = async (ctx, request) => {
  const { id, taskId } = validate(boardCardParams, request.params, 'params');
  const { auth, viewer, board } = await writing(ctx, authOf(request), id);
  const column = validate(boardPlace, request.body, 'body').column;
  await projectOfTask(ctx, auth, taskId);
  await ctx.services.tasks.placeCard({ board, viewer }, { taskId, column });
  const { title } = await ctx.services.tasks.find(taskId);
  await audit(ctx.services, request, {
    action: 'task.card-move',
    target: board.id,
    data: { ...logged(board), task: title, taskId, column },
  });

  return { moved: true };
};

/**
 * Mounts the boards of tasks.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTaskBoardRoutes = async (app, ctx) => {
  const reads = requireRead();
  const writes = requireAction('request');
  const board = '/tasks/boards/:id';

  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/tasks/boards',
      preHandler: reads,
      handler: listBoards,
    },
    {
      method: 'POST',
      url: '/tasks/boards',
      preHandler: writes,
      handler: addBoard,
    },
    { method: 'GET', url: board, preHandler: reads, handler: getBoard },
    { method: 'PATCH', url: board, preHandler: writes, handler: updateBoard },
    { method: 'DELETE', url: board, preHandler: writes, handler: removeBoard },
    {
      method: 'GET',
      url: `${board}/tasks`,
      preHandler: reads,
      handler: listTasks,
    },
    {
      method: 'GET',
      url: `${board}/candidates`,
      preHandler: writes,
      handler: listCandidates,
    },
    {
      method: 'POST',
      url: `${board}/tasks`,
      preHandler: writes,
      handler: putTask,
    },
    {
      method: 'DELETE',
      url: `${board}/tasks/:taskId`,
      preHandler: writes,
      handler: takeTask,
    },
    {
      method: 'POST',
      url: `${board}/tasks/:taskId/move`,
      preHandler: writes,
      handler: moveCard,
    },
  ]);
};
