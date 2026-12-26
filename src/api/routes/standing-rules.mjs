import { z } from 'zod';

import { listed } from '#access/sensitive.mjs';
import { forbidden } from '#core/errors.mjs';
import { ruleInput } from '#services/standing-approvals.mjs';

import { authOf } from '../auth/caller.mjs';
import { validate } from '../validation.mjs';
import { assertOwner } from './approval-batch.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { SensitiveAction } from '#access/sensitive.mjs' */
/** @import { RouteContext, RouteSpec } from '../types.d.ts' */

export const refParams = z.strictObject({ ref: z.string().min(1).max(100) });

export const standingRuleBody = ruleInput.extend({
  ownerId: z.string().min(1).max(100).optional(),
});

/** @type {RouteSpec['handler']} */
export const readRules = (ctx, request) => {
  assertOwner(authOf(request));
  return ctx.services.approvals.listRules();
};

/** @param {boolean} edit - Replace an existing rule
 * @returns {RouteSpec['handler']} Owner rule authoring handler */
export const writeRule = edit => (ctx, request) => {
  const auth = authOf(request);
  assertOwner(auth);
  const { ownerId, ...body } = validate(standingRuleBody, request.body, 'body');
  const owner = auth.via === 'socket' ? ownerId : auth.personId;
  if (!owner || (auth.via === 'web' && ownerId && ownerId !== owner)) {
    throw forbidden('A standing approval must identify its authorizing owner');
  }
  const id = edit
    ? validate(refParams, request.params, 'params').ref
    : undefined;
  return ctx.services.approvals.saveRule(
    { id: owner, via: auth.via },
    body,
    id
  );
};

/**
 * A standing approval, new or changed: it approves while nobody looks.
 *
 * @param {RouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<SensitiveAction>} The action
 */
export const standsIn = async (ctx, request) => {
  // A token may not, whatever it sends.
  if (authOf(request).via === 'token') {
    return { line: 'approvals', sentence: 'Let reviews go on without asking' };
  }

  const { projectIds, maxRounds, expiresAt } = validate(
    standingRuleBody,
    request.body,
    'body'
  );
  const names = [];

  for (const id of new Set(projectIds)) {
    const project = await ctx.services.projects.get(id);

    names.push(project.name);
  }

  const until = new Date(expiresAt).toISOString().slice(0, 10);

  return {
    line: 'approvals',
    sentence: `Let reviews in ${listed(names)} go on for up to ${maxRounds} rounds without asking, until ${until}`,
  };
};

/** @type {RouteSpec['handler']} */
export const withdrawRule = (ctx, request) => {
  const { actor, personId, via } = authOf(request);
  assertOwner(authOf(request));
  const { ref } = validate(refParams, request.params, 'params');
  return ctx.services.approvals.revokeRule(ref, {
    actor,
    actorPersonId: personId ?? undefined,
    via,
  });
};
