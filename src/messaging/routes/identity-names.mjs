import { z } from 'zod';

import { requireAdmin } from '#api/auth/guard.mjs';
import { validate } from '#api/validation.mjs';

import { lookUpIdentityNames } from '../identity-lookup.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { RouteSpec } from '#api/types.d.ts' */
/** @import { MessagingRouteContext } from '../types.d.ts' */

export const identityNamesBody = z.strictObject({
  person: z.string().min(1).max(200).optional(),
  force: z.boolean().optional(),
});

/**
 * Looks up the names behind chat identities with the connected bots: one
 * person's or everyone's, those not learned in the last day, or all with
 * `force`. A node that does not run messaging has no bot to ask, and looks
 * nothing up.
 *
 * @param {MessagingRouteContext} ctx - The route context
 * @param {FastifyRequest} request - The request
 * @returns {Promise<{ looked: number, learned: number }>} How many were
 * looked up and how many names changed
 */
const refreshNames = async (ctx, request) => {
  const body = validate(identityNamesBody, request.body ?? {}, 'body');
  let people;
  if (body.person) {
    const person = await ctx.services.people.get(body.person);

    people = [person];
  } else {
    people = await ctx.services.people.list();
  }

  return lookUpIdentityNames(
    {
      services: ctx.services,
      runtimes: ctx.currentHub()?.runtimes() ?? [],
      now: ctx.clock.now(),
    },
    people,
    { force: body.force }
  );
};

/** @type {RouteSpec<MessagingRouteContext>[]} */
export const IDENTITY_NAME_ROUTES = [
  {
    method: 'POST',
    url: '/people/identity-names',
    noToken: true,
    preHandler: requireAdmin(),
    handler: refreshNames,
  },
];
