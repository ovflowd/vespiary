import { z } from 'zod';

import { notifyMentions } from '#messaging/mentions.mjs';

import { authOf } from '../auth/caller.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import { assertMayIn, isPersonToken } from '../auth/rights.mjs';
import { visibleJob } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';

/** @import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth, RouteContext, RouteSpec } from '../types.d.ts' */

/** @typedef {Awaited<ReturnType<RouteContext['services']['jobComments']['add']>>} JobComment */
/** @typedef {{ comments: JobComment[], next: string | null | undefined }} CommentPage */

export const commentsQuery = z.strictObject({
  before: z
    .string()
    .regex(/^jc_[a-z\d]+$/)
    .optional(),
});
export const commentsBody = z.strictObject({
  text: z.string().trim().min(1).max(6000),
});

/**
 * Who a comment is by. What a program wrote must not read as if its person had.
 * @param {Auth} auth - The caller
 * @returns {string} e.g. `Lea`, or `Lea via n8n`
 */
const authorOf = auth => {
  const name = auth.personName ?? auth.actor;

  return isPersonToken(auth)
    ? `${name} via ${auth.actor.replace(/^token:/, '')}`
    : name;
};

/** @type {RouteSpec[]} */
const routes = [
  {
    method: 'GET',
    url: '/jobs/:id/comments',
    preHandler: requireRead(),
    /**
     * Read discussion after checking job access.
     * @param {RouteContext} ctx - Daemon services
     * @param {FastifyRequest} request - Caller and query
     * @returns {Promise<CommentPage>}
     * Comments and a cursor for older entries when available.
     */
    async handler(ctx, request) {
      const { id } = validate(idParams, request.params, 'params');
      const { before } = validate(commentsQuery, request.query, 'query');
      const job = await visibleJob(ctx.services, authOf(request), id);
      const comments = await ctx.services.jobComments.list(job, before);
      return {
        comments,
        next: comments.length === 50 ? comments.at(-1)?.id : null,
      };
    },
  },
  {
    method: 'POST',
    url: '/jobs/:id/comments',
    preHandler: requireAction('request'),
    /**
     * Record a comment after checking project permissions.
     * @param {RouteContext} ctx - Daemon services
     * @param {FastifyRequest} request - Caller and comment
     * @param {FastifyReply} reply - Created response
     * @returns {Promise<JobComment>}
     * The persisted comment with its author and timestamp.
     */
    async handler(ctx, request, reply) {
      const { id } = validate(idParams, request.params, 'params');
      const { text } = validate(commentsBody, request.body, 'body');
      const auth = authOf(request);
      const job = await visibleJob(ctx.services, auth, id);
      const project = await ctx.services.projects.get(job.projectId);
      assertMayIn(auth, 'request', project);
      const comment = await ctx.services.jobComments.add(
        job,
        authorOf(auth),
        text
      );
      await notifyMentions(ctx, comment.text, auth.personId, project.id);
      reply.status(201);
      return comment;
    },
  },
];

/**
 * Mount job discussion alongside the job's other subresources.
 * @param {FastifyInstance} app - API
 * @param {RouteContext} ctx - Daemon services
 */
export const registerJobComments = async (app, ctx) => {
  mountRoutes(app, ctx, routes);
};
