import { z } from 'zod';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction } from '../auth/guard.mjs';
import { assertMayIn } from '../auth/rights.mjs';
import { visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';
import { ownerLoosening } from './landing-confirm.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const orchestratorBody = z.strictObject({ on: z.boolean().nullable() });

/**
 * Sets whether the orchestrator may approve landings of a project. Turning it
 * on is for owners with a passkey, turning it off for who manages the project.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The project with its switch
 */
const setOrchestratorApproval = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const found = await visibleProject(ctx.services, auth, id);

  assertMayIn(auth, 'manage', found);

  const { on } = validate(
    orchestratorBody,
    request.body,
    'orchestrator approval'
  );
  const { projects } = ctx.services;
  const project = await projects.setOrchestratorApproval(found.id, {
    on,
    confirmLoosening: ownerLoosening(ctx, auth),
  });
  await audit(ctx.services, request, {
    action: 'project.orchestrator-approval',
    target: project.id,
    data: { on },
  });
  const switches = await projects.orchestratorApprovals([project.id]);

  return { ...project, orchestratorApproval: switches.get(project.id) };
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'PUT',
    url: '/projects/:id/orchestrator-approval',
    preHandler: requireAction('manage'),
    sensitive: { lines: ['landing'] },
    handler: setOrchestratorApproval,
  },
];

/**
 * The switch that lets the orchestrator approve a project's landings.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerOrchestratorApprovalRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
