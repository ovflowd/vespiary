/** What a project checks before it lands work, and the choice of it. */

import { z } from 'zod';

import { assertConfirmed, shown } from '#access/sensitive.mjs';
import { conflict, forbidden } from '#core/errors.mjs';
import { checkChoices, chosenOverrides } from '#services/check-choices.mjs';
import { keepRunning, noteAsked } from '#services/check-trials.mjs';

import { audit } from '../audit.mjs';
import { authOf } from '../auth/caller.mjs';
import { requireAction, requireRead } from '../auth/guard.mjs';
import { assertMayIn } from '../auth/rights.mjs';
import { visibleProject } from '../auth/scope/visibility.mjs';
import { mountRoutes } from '../mount-routes.mjs';
import { idParams, validate } from '../validation.mjs';
import { ownerLoosening } from './landing-confirm.mjs';
import { confirmedChange } from './projects.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { Project } from '#services/types.d.ts' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const checkChoiceBody = z.strictObject({
  mode: z.enum(['everything', 'needed']).optional(),
  runs: z
    .record(
      z.string().regex(/^[0-9a-f]{64}$/),
      z.enum(['always', 'when-it-matters', 'after-landing'])
    )
    .optional(),
  alone: z.record(z.string().regex(/^[0-9a-f]{64}$/), z.boolean()).optional(),
});

export const checkAnswerBody = z.strictObject({
  check: z.string().regex(/^[0-9a-f]{64}$/),
  leaveOut: z.boolean(),
});

/**
 * What a project checks before it lands work, and what it can leave out.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The level and the checks
 */
const getCheckSteps = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const project = await visibleProject(ctx.services, authOf(request), id);
  return checkChoices(ctx.services, project);
};

/**
 * Changes what may be left out. It writes the list of steps of the project, so
 * it is for who may write that: an owner with a passkey.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The level and the checks
 */
const setCheckSteps = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const choice = validate(checkChoiceBody, request.body, 'body');
  const auth = authOf(request);
  const current = await visibleProject(ctx.services, auth, id);

  assertMayIn(auth, 'manage', current);

  return storeChoice(ctx, request, current, choice);
};

/**
 * Answers whether a check that the trials never needed is to be left out. Only
 * a person can: never a token, and not the CLI on the server, which an agent
 * there may use.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<unknown>} The level and the checks
 */
const answerCheckQuestion = async (ctx, request) => {
  const { id } = validate(idParams, request.params, 'params');
  const auth = authOf(request);
  const place = {
    line: /** @type {const} */ ('commands'),
    sessionOnly: true,
    page: '/#/projects',
    where: 'Projects',
  };
  // Refused before anything about the project is read.
  if (auth.via !== 'web') {
    await assertConfirmed(ctx, auth, {
      ...place,
      sentence: 'Answer which checks a project may skip',
    });
  }
  const current = await visibleProject(ctx.services, auth, id);

  assertMayIn(auth, 'manage', current);
  const { check, leaveOut } = validate(checkAnswerBody, request.body, 'body');
  if (auth.role !== 'admin') {
    throw forbidden('Only an owner can answer this');
  }
  const { suggested } = await checkChoices(ctx.services, current);
  const asked = suggested.find(one => one.id === check);
  if (!asked) {
    throw conflict('This question is no longer open. Load the page again.');
  }
  let choices;
  // Keeping a check running loosens nothing, so a person needs no passkey.
  if (leaveOut) {
    await assertConfirmed(ctx, auth, {
      ...place,
      sentence: `Skip ${shown(asked.name)} when it cannot matter, in the project ${shown(current.name)}`,
    });
    choices = await storeChoice(ctx, request, current, {
      runs: { [check]: 'when-it-matters' },
    });
  } else {
    await noteAsked(ctx.services, current.id, check, { no: true });
    await audit(ctx.services, request, {
      action: 'project.update',
      target: current.id,
      data: { keepRunning: asked.name },
    });
    choices = await checkChoices(ctx.services, current);
  }
  await ctx.services.eventsLog.endAlerts(
    { kind: 'checks.suggest', projectId: current.id, check },
    'Answered'
  );
  return choices;
};

/**
 * Remembers a choice of `always` that the project's list does not show.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {Project} before - The project as it was
 * @param {ReturnType<typeof checkChoiceBody.parse>} choice - What was chosen
 */
const noteKept = async (ctx, request, before, { runs = {} }) => {
  const kept = await keepRunning(ctx.services, before, runs);
  if (kept.length) {
    await audit(ctx.services, request, {
      action: 'project.update',
      target: before.id,
      data: { keepRunning: kept },
    });
  }
};

/**
 * Writes a choice of what is checked into the project.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @param {Project} current - The project
 * @param {ReturnType<typeof checkChoiceBody.parse>} choice - What was chosen
 * @returns {Promise<Awaited<ReturnType<typeof checkChoices>>>} The level and
 * the checks
 */
const storeChoice = async (ctx, request, current, choice) => {
  const auth = authOf(request);
  const providerOverrides = await chosenOverrides(
    ctx.services,
    current,
    choice
  );
  if (!providerOverrides) {
    await noteKept(ctx, request, current, choice);
    return checkChoices(ctx.services, current);
  }
  const project = await ctx.services.projects.update(
    current.id,
    { providerOverrides: /** @type {any} */ (providerOverrides) },
    {
      revision: current.revision,
      check: confirmedChange(ctx, auth),
      confirmLoosening: ownerLoosening(ctx, auth),
      restartsPlans: auth.via === 'web',
    }
  );
  await audit(ctx.services, request, {
    action: 'project.update',
    target: project.id,
    data: { checkSteps: providerOverrides.checkSteps },
  });
  await noteKept(ctx, request, current, choice);
  return checkChoices(ctx.services, project);
};

/** @type {RouteSpec[]} */
const ROUTES = [
  {
    method: 'GET',
    url: '/projects/:id/check-steps',
    preHandler: requireRead(),
    handler: getCheckSteps,
  },
  {
    method: 'PUT',
    url: '/projects/:id/check-steps',
    preHandler: requireAction('manage'),
    // As a change of the project: compared inside the write.
    sensitive: { lines: ['commands', 'landing'] },
    handler: setCheckSteps,
  },
  {
    method: 'POST',
    url: '/projects/:id/check-steps/answer',
    preHandler: requireAction('manage'),
    // A yes asks for the passkey in the handler.
    sensitive: { lines: ['commands'] },
    handler: answerCheckQuestion,
  },
];

/**
 * The routes of a project's checks.
 *
 * @param {FastifyInstance} app - The /api/v1 scope
 * @param {RouteContext} ctx - The route context
 * @returns {Promise<void>}
 */
export const registerCheckStepRoutes = async (app, ctx) => {
  mountRoutes(app, ctx, ROUTES);
};
