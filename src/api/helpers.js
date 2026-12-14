import { z } from "zod";

import { unauthenticated } from "../core/errors.js";
import { parseInput } from "../services/shared.js";

/** @import { FastifyRequest } from 'fastify' */
/** @import { Services } from '../services/index.js' */
/** @import { Auth } from './auth/guard.js' */

/**
 * zod-validates a request part and throws E_INVALID (400) with the issues.
 * @template {z.ZodType} S
 * @param {S} schema
 * @param {unknown} value
 * @param {string} [what]
 * @returns {z.output<S>}
 */
export function validate(schema, value, what = "request") {
  return parseInput(schema, value ?? {}, what);
}

/**
 * @param {FastifyRequest} request
 * @returns {Auth}
 */
export function authOf(request) {
  if (!request.auth) throw unauthenticated("authentication required");
  return request.auth;
}

/**
 * The `{ by }` actor passed to service mutations.
 * @param {FastifyRequest} request
 */
export function actorOf(request) {
  return { by: authOf(request).actor };
}

/**
 * Records an audit row for a mutation made through the API.
 * @param {Services} services
 * @param {FastifyRequest} request
 * @param {string} action
 * @param {string | null} target
 * @param {unknown} [data]
 */
export async function audit(services, request, action, target, data) {
  const auth = authOf(request);
  await services.audit.record({ actor: auth.actor, via: auth.via, action, target, data });
}

export const idParams = z.strictObject({ id: z.string().min(1).max(200) });

/** Query-string boolean: `1`, `true`, `yes` (anything else false). */
export const queryFlag = z
  .union([z.string(), z.boolean()])
  .optional()
  .transform((value) => value === true || (typeof value === "string" && /^(1|true|yes)$/i.test(value)));

/** Comma-separated (or repeated) query values. */
export const queryList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((value) =>
    value === undefined
      ? undefined
      : [value]
          .flat()
          .flatMap((item) => item.split(","))
          .map((item) => item.trim())
          .filter(Boolean),
  );
