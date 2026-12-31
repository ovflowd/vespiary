/** Tasks people write down: read, write, order and start them. */

import { z } from 'zod';

import { forbidden, notFound } from '#core/errors.mjs';
import { seesProject } from '#services/read-scope.mjs';
import {
  taskInput,
  taskMove,
  taskPatch,
  taskStart,
} from '#services/tasks/write.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import { assertMayIn, isPerson } from '../auth/rights.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { jobSearchQuery } from '../query-schemas.mjs';
import { idParams, validate } from '../validation.mjs';
import { enqueueActor } from './queue-links.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { TaskWriter } from '#services/tasks/types.d.ts' */
/** @import { Permission, Project } from '#services/types.d.ts' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

export const plannedTasksQuery = z.strictObject({
  project: z.string().min(1).optional(),
  q: jobSearchQuery,
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/**
 * Tasks are written by people and by the command on the server. No other token
 * writes them: a task keeps who wrote it, so its job waits for the approval
 * that person's own job would.
 *
 * @param {Auth} auth - The caller
 * @returns {void}
 * @throws `E_FORBIDDEN`
 */
const assertWrites = auth => {
  if (!isPerson(auth) && auth.via !== 'socket') {
    throw forbidden('Only a person can write or start a task');
  }
};

/**
 * @param {Auth} auth - The caller
 * @param {Project} project - Where
 * @param {Permission} permission - What it takes
 * @returns {boolean} Whether they have it there
 */
const holds = (auth, project, permission) => {
  try {
    assertMayIn(auth, permission, project);

    return true;
  } catch {
    return false;
  }
};

/**
 * @param {Auth} auth - The caller
 * @param {Project} project - Where
 * @returns {TaskWriter} Them, as the tasks service takes a writer
 */
const writerOf = (auth, project) => ({
  by: auth.personId ? `person:${auth.personId}` : auth.actor,
  personId: auth.personId ?? null,
  steer: holds(auth, project, 'steer'),
});

/**
 * A task of a project the caller may read, and that project. Any other is
 * answered as a missing one.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string} id - The task
 * @returns {Promise<Project>} Its project
 */
const projectOfTask = async ({ services }, auth, id) => {
  const task = await services.tasks.find(id);
  const scope = await readScope(services, auth);

  if (!seesProject(scope, task.projectId)) {
    throw notFound(`task ${id} not found`);
  }

  return services.projects.get(task.projectId);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {string} id - A task
 * @returns {Promise<{ task: unknown }>} It, with how far it is
 */
const shown = async (ctx, id) => {
  const task = await ctx.services.tasks.view(id);

  return { task };
};

/**
 * An orchestrator could copy what somebody wrote into a job of its own, which
 * would then carry nobody who asked for it.
 *
 * @param {{ role: string }} auth - Who reads
 * @param {Record<string, any>} task - A task
 * @returns {Record<string, any>} It, without its words for an orchestrator
 */
const withheld = ({ role }, task) =>
  role === 'orchestrator' ? { ...task, title: '', body: '' } : task;

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The open tasks in order, then the others
 */
const listPlanned = async (ctx, request) => {
  const query = validate(plannedTasksQuery, request.query, 'query');
  const auth = authOf(request);
  const scope = await readScope(ctx.services, auth);
  let project;

  if (query.project) {
    project = await visibleProject(ctx.services, auth, query.project);
  }

  // A search would tell an orchestrator what the words it may not see say.
  const q = auth.role === 'orchestrator' ? undefined : query.q;
  const page = await ctx.services.tasks.list({
    ...query,
    q,
    scope,
    project: project?.id,
  });

  return { ...page, tasks: page.tasks.map(task => withheld(auth, task)) };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} One task
 */
const getPlanned = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  await projectOfTask(ctx, auth, id);
  const { task } = await shown(ctx, id);

  return { task: withheld(auth, /** @type {Record<string, any>} */ (task)) };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - For the 201
 * @returns {Promise<unknown>} The new task
 */
const addTask = async (ctx, request, reply) => {
  const auth = authOf(request);
  assertWrites(auth);
  const body = validate(taskInput, request.body, 'body');
  const project = await visibleProject(ctx.services, auth, body.project);
  assertMayIn(auth, 'request', project);
  const { id } = await ctx.services.tasks.add(
    { ...body, project: project.id },
    writerOf(auth, project)
  );
  await audit(ctx.services, request, {
    action: 'task.add',
    target: id,
    data: { project: project.id, title: body.title },
  });
  reply.code(201);

  return shown(ctx, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The changed task
 */
const updateTask = async (ctx, request) => {
  const auth = authOf(request);
  assertWrites(auth);
  const { id } = validate(idParams, request.params, 'params');
  const project = await projectOfTask(ctx, auth, id);
  assertMayIn(auth, 'request', project);
  const input = validate(taskPatch, request.body, 'body');
  await ctx.services.tasks.update({ id, input }, writerOf(auth, project));
  await audit(ctx.services, request, {
    action: 'task.update',
    target: id,
    data: { fields: Object.keys(input), stage: input.stage },
  });

  return shown(ctx, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The moved task
 */
const moveTask = async (ctx, request) => {
  const auth = authOf(request);
  assertWrites(auth);
  const { id } = validate(idParams, request.params, 'params');
  const project = await projectOfTask(ctx, auth, id);
  assertMayIn(auth, 'steer', project);
  const input = validate(taskMove, request.body, 'body');
  await ctx.services.tasks.move(id, input);
  await audit(ctx.services, request, {
    action: 'task.move',
    target: id,
    data: { to: input.to },
  });

  return shown(ctx, id);
};

/**
 * Queues a task's job as the person who pressed Start, who could queue it
 * themselves and may steer work there.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The started task
 */
const startTask = async (ctx, request) => {
  const auth = authOf(request);
  assertWrites(auth);
  const { id } = validate(idParams, request.params, 'params');
  const project = await projectOfTask(ctx, auth, id);
  assertMayIn(auth, 'steer', project);
  assertMayIn(auth, 'queue', project);
  const input = validate(taskStart, request.body, 'body');
  const actor = await enqueueActor(ctx, request, auth, { project: project.id });
  const { jobId } = await ctx.services.tasks.start({ id, input }, actor);
  await audit(ctx.services, request, {
    action: 'task.start',
    target: id,
    data: { jobId },
  });

  return shown(ctx, id);
};

/**
 * Mounts the stored tasks.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerPlannedTaskRoutes = async (app, ctx) => {
  // Only built-in groups hold `steer`, and each of them may post requests.
  const writes = requireAction('request');
  const steers = requireAction('steer');

  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/tasks/planned',
      preHandler: requireRead(),
      handler: listPlanned,
    },
    {
      method: 'GET',
      url: '/tasks/planned/:id',
      preHandler: requireRead(),
      handler: getPlanned,
    },
    {
      method: 'POST',
      url: '/tasks/planned',
      preHandler: writes,
      handler: addTask,
    },
    {
      method: 'PATCH',
      url: '/tasks/planned/:id',
      preHandler: writes,
      handler: updateTask,
    },
    {
      method: 'POST',
      url: '/tasks/planned/:id/move',
      preHandler: steers,
      handler: moveTask,
    },
    {
      method: 'POST',
      url: '/tasks/planned/:id/start',
      preHandler: steers,
      handler: startTask,
    },
  ]);
};
