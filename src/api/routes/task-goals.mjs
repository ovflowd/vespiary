/** Goals of tasks: write, read, start and pause them. */

import { notFound } from '#core/errors.mjs';
import { seesProject } from '#services/read-scope.mjs';
import {
  goalInput,
  goalPatch,
  goalStart,
  goalsQuery,
} from '#services/tasks/goals.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import { assertMayIn } from '../auth/rights.mjs';
import { readScope, visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';
import { assertWrites, withheld, writerOf } from './planned-tasks.mjs';
import { enqueueActor } from './queue-links.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { Auth, RouteContext } from '../types.d.ts' */

/**
 * @param {{ role: string }} auth - Who reads
 * @param {Record<string, any>} goal - A goal
 * @returns {Record<string, any>} It, for an orchestrator without the words
 * somebody wrote, as a task is
 */
const goalFor = (auth, goal) => {
  if (auth.role !== 'orchestrator') {
    const tasks = goal.tasks?.map((/** @type {Record<string, any>} */ task) =>
      withheld(auth, task)
    );

    return { ...goal, ...(tasks && { tasks }) };
  }

  const tasks = goal.tasks?.map((/** @type {Record<string, any>} */ task) => ({
    ...withheld(auth, task),
    waits: null,
  }));

  return {
    ...goal,
    title: '',
    body: '',
    reason: null,
    ...(tasks && {
      tasks,
      elsewhere: goal.elsewhere.map(
        (/** @type {Record<string, any>} */ task) => ({ ...task, title: '' })
      ),
    }),
  };
};

/**
 * A goal of a project the caller may read, and that project. Any other is
 * answered as a missing one.
 *
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string} id - The goal
 * @returns {Promise<Project>} Its project
 */
const projectOfGoal = async ({ services }, auth, id) => {
  const goal = await services.tasks.goal(id);
  const scope = await readScope(services, auth);

  if (!seesProject(scope, goal.projectId)) {
    throw notFound(`goal ${id} not found`);
  }

  return services.projects.get(goal.projectId);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {Auth} auth - The caller
 * @param {string} id - A goal
 * @returns {Promise<{ goal: Record<string, any> }>} It with its tasks
 */
const shownGoal = async (ctx, auth, id) => {
  const goal = await ctx.services.tasks.goalView(id);

  return { goal: goalFor(auth, goal) };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} A page of goals of readable projects
 */
const listGoals = async (ctx, request) => {
  const query = validate(goalsQuery, request.query, 'query');
  const auth = authOf(request);
  const scope = await readScope(ctx.services, auth);
  let project;

  if (query.project) {
    project = await visibleProject(ctx.services, auth, query.project);
  }

  const page = await ctx.services.tasks.goals({
    ...query,
    scope,
    project: project?.id,
  });

  return { ...page, goals: page.goals.map(goal => goalFor(auth, goal)) };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} One goal
 */
const getGoal = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  await projectOfGoal(ctx, auth, id);

  return shownGoal(ctx, auth, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - For the 201
 * @returns {Promise<unknown>} The new goal
 */
const addGoal = async (ctx, request, reply) => {
  const auth = authOf(request);
  assertWrites(auth);
  const body = validate(goalInput, request.body, 'body');
  const project = await visibleProject(ctx.services, auth, body.project);
  assertMayIn(auth, 'request', project);
  const { id } = await ctx.services.tasks.addGoal(
    { ...body, project: project.id },
    writerOf(auth, project)
  );
  await audit(ctx.services, request, {
    action: 'task.goal-add',
    target: id,
    data: { project: project.id, title: body.title },
  });
  reply.code(201);

  return shownGoal(ctx, auth, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ auth: Auth, id: string, project: Project }>} A person who
 * writes, the goal they name and its project
 */
const writing = async (ctx, request) => {
  const auth = authOf(request);
  assertWrites(auth);
  const { id } = validate(idParams, request.params, 'params');
  const project = await projectOfGoal(ctx, auth, id);
  assertMayIn(auth, 'request', project);

  return { auth, id, project };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The changed goal
 */
const updateGoal = async (ctx, request) => {
  const { auth, id, project } = await writing(ctx, request);
  const input = validate(goalPatch, request.body, 'body');
  await ctx.services.tasks.updateGoal({ id, input }, writerOf(auth, project));
  await audit(ctx.services, request, {
    action: 'task.goal-update',
    target: id,
    data: { fields: Object.keys(input) },
  });

  return shownGoal(ctx, auth, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} That it is gone
 */
const removeGoal = async (ctx, request) => {
  const { auth, id, project } = await writing(ctx, request);
  await ctx.services.tasks.removeGoal(id, writerOf(auth, project));
  await audit(ctx.services, request, {
    action: 'task.goal-remove',
    target: id,
  });

  return { removed: id };
};

/**
 * Starting a goal takes what starting each of its tasks takes.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ auth: Auth, id: string, project: Project }>} Who asks,
 * the goal and its project
 */
const starting = async (ctx, request) => {
  const found = await writing(ctx, request);
  assertMayIn(found.auth, 'steer', found.project);
  assertMayIn(found.auth, 'queue', found.project);

  return found;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} What somebody reads before they start the goal
 */
const previewStart = async (ctx, request) => {
  const { id } = await starting(ctx, request);
  const preview = await ctx.services.tasks.goalPreview(id);

  return { preview };
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The running goal
 */
const startGoal = async (ctx, request) => {
  const { auth, id, project } = await starting(ctx, request);
  const input = validate(goalStart, request.body, 'body');
  const actor = await enqueueActor(ctx, request, auth, { project: project.id });
  await ctx.services.tasks.startGoal({ id, input }, actor);
  await audit(ctx.services, request, { action: 'task.goal-start', target: id });

  return shownGoal(ctx, auth, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The paused goal
 */
const pauseGoal = async (ctx, request) => {
  const { auth, id, project } = await writing(ctx, request);
  assertMayIn(auth, 'steer', project);
  await ctx.services.tasks.pauseGoal(id);
  await audit(ctx.services, request, { action: 'task.goal-pause', target: id });

  return shownGoal(ctx, auth, id);
};

/**
 * Mounts the goals.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTaskGoalRoutes = async (app, ctx) => {
  const writes = requireAction('request');
  const steers = requireAction('steer');

  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/tasks/goals',
      preHandler: requireRead(),
      handler: listGoals,
    },
    {
      method: 'GET',
      url: '/tasks/goals/:id',
      preHandler: requireRead(),
      handler: getGoal,
    },
    {
      method: 'POST',
      url: '/tasks/goals',
      preHandler: writes,
      handler: addGoal,
    },
    {
      method: 'PATCH',
      url: '/tasks/goals/:id',
      preHandler: writes,
      handler: updateGoal,
    },
    {
      method: 'DELETE',
      url: '/tasks/goals/:id',
      preHandler: writes,
      handler: removeGoal,
    },
    {
      method: 'GET',
      url: '/tasks/goals/:id/start',
      preHandler: steers,
      handler: previewStart,
    },
    {
      method: 'POST',
      url: '/tasks/goals/:id/start',
      preHandler: steers,
      handler: startGoal,
    },
    {
      method: 'POST',
      url: '/tasks/goals/:id/pause',
      preHandler: steers,
      handler: pauseGoal,
    },
  ]);
};
