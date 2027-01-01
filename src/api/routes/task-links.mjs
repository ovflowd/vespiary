/** Linking jobs to tasks, and adding tasks from open issues. */

import { z } from 'zod';

import { taskIssue } from '#git/task-issue.mjs';
import { issueSearch, taskImport } from '#services/tasks/import.mjs';
import { jobCandidates, taskJob } from '#services/tasks/links.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction } from '../auth/guard.mjs';
import { assertMayIn } from '../auth/rights.mjs';
import { visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';
import {
  assertWrites,
  projectOfTask,
  shown,
  writerOf,
} from './planned-tasks.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { RouteContext } from '../types.d.ts' */

export const taskJobParams = idParams.extend({ jobId: taskJob.shape.job });

/**
 * The task and its job are of one project, where linking takes the right to
 * change both: to steer work and to change the queue.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {string} id - The task
 */
const assertMayLink = async (ctx, request, id) => {
  const auth = authOf(request);
  assertWrites(auth);
  const project = await projectOfTask(ctx, auth, id);
  assertMayIn(auth, 'steer', project);
  assertMayIn(auth, 'queue', project);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} A page of jobs that could be linked
 */
const listCandidates = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  await assertMayLink(ctx, request, id);
  const query = validate(jobCandidates, request.query, 'query');
  const page = await ctx.services.tasks.candidates(id, query);

  return page;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The task with the job in it
 */
const linkJob = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  await assertMayLink(ctx, request, id);
  const input = validate(taskJob, request.body, 'body');
  await ctx.services.tasks.link(id, input);
  await audit(ctx.services, request, {
    action: 'task.link',
    target: id,
    data: { jobId: input.job },
  });

  return shown(ctx, id);
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The task without the job
 */
const unlinkJob = async (ctx, request) => {
  const { id, jobId } = validate(taskJobParams, request.params, 'params');
  await assertMayLink(ctx, request, id);
  await ctx.services.tasks.unlink(id, jobId);
  await audit(ctx.services, request, {
    action: 'task.unlink',
    target: id,
    data: { jobId },
  });

  return shown(ctx, id);
};

/**
 * Titles come from the Git host, so only people who could add a task read them
 * here: no orchestrator or job does.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request, of a caller `assertWrites` let in
 * @param {string} name - The project asked for
 * @returns {Promise<string>} Its id
 */
const importingProject = async (ctx, request, name) => {
  const auth = authOf(request);
  const project = await visibleProject(ctx.services, auth, name);
  assertMayIn(auth, 'request', project);

  return project.id;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} A page of open issues
 */
const listIssues = async (ctx, request) => {
  assertWrites(authOf(request));
  const query = validate(issueSearch, request.query, 'query');
  const project = await importingProject(ctx, request, query.project);
  const page = await ctx.services.tasks.openIssues({ ...query, project });

  return page;
};

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {FastifyReply} reply - For the 201
 * @returns {Promise<unknown>} The new task
 */
const addIssue = async (ctx, request, reply) => {
  assertWrites(authOf(request));
  const body = validate(taskImport, request.body, 'body');
  const project = await importingProject(ctx, request, body.project);
  const found = await ctx.services.projects.get(project);
  const { id } = await ctx.services.tasks.addIssue(
    { ...body, project },
    writerOf(authOf(request), found)
  );
  await audit(ctx.services, request, {
    action: 'task.add',
    target: id,
    data: { project, issue: body.issue },
  });
  reply.code(201);

  return shown(ctx, id);
};

export const issueConfirmation = z.strictObject({
  confirm: z.literal(true),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});

/**
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - Preview or explicit confirmation
 * @returns {Promise<unknown>} The draft or the task with its issue
 */
const makeIssue = async (ctx, request) => {
  const auth = authOf(request);
  assertWrites(auth);
  const { id } = validate(idParams, request.params, 'params');
  const project = await projectOfTask(ctx, auth, id);
  assertMayIn(auth, 'steer', project);
  const confirmation =
    request.method === 'POST'
      ? validate(issueConfirmation, request.body, 'body').digest
      : undefined;
  const result = await taskIssue(ctx, project, {
    id,
    writer: writerOf(auth, project),
    confirmation,
  });
  if ('preview' in result) {
    return result;
  }
  await audit(ctx.services, request, {
    action: 'task.issue',
    target: id,
    data: { issue: result.url },
  });
  return shown(ctx, id);
};

/**
 * Mounts links between tasks, jobs and issues.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerTaskLinkRoutes = async (app, ctx) => {
  const writes = requireAction('request');
  const steers = requireAction('steer');

  mountRoutes(app, ctx, [
    {
      method: 'GET',
      url: '/tasks/planned/:id/issue',
      preHandler: steers,
      handler: makeIssue,
    },
    {
      method: 'POST',
      url: '/tasks/planned/:id/issue',
      preHandler: steers,
      handler: makeIssue,
    },
    {
      method: 'GET',
      url: '/tasks/planned/issues',
      preHandler: writes,
      handler: listIssues,
    },
    {
      method: 'POST',
      url: '/tasks/planned/issues',
      preHandler: writes,
      handler: addIssue,
    },
    {
      method: 'GET',
      url: '/tasks/planned/:id/jobs',
      preHandler: steers,
      handler: listCandidates,
    },
    {
      method: 'POST',
      url: '/tasks/planned/:id/jobs',
      preHandler: steers,
      handler: linkJob,
    },
    {
      method: 'DELETE',
      url: '/tasks/planned/:id/jobs/:jobId',
      preHandler: steers,
      handler: unlinkJob,
    },
  ]);
};
