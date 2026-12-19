import { z } from 'zod';

import { requireAdmin } from '#api/auth/guard.mjs';
import { idParams, validate } from '#api/helpers.mjs';
import { conflict } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import { getProvider } from '../registry.mjs';
import proof from './proof.json' with { type: 'json' };

/** @import {FastifyInstance} from 'fastify' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Detector} from '../types.d.ts' */
/** @import {Role} from './types.d.ts' */

export const conformBody = z.strictObject({
  role: z.enum(['job', 'orchestrator', 'both']).default('both'),
  live: z.boolean().default(false),
});
const namespace = 'provider-conformance';

/**
 * @param {ModuleContext} ctx - Node
 * @param {string} id - Adapter id
 */
async function history(ctx, id) {
  const key = `${ctx.nodeId}:${id}`;
  const value = await ctx.services.kv.get(namespace, key);
  return { key, value: value ?? { live: {}, offline: {} } };
}

/**
 * @param {ModuleContext} ctx - Node
 * @param {string} id - Adapter id
 * @param {{orchestrator:string|null,swarm:string|null,research:string|null}} roles - Configured eligibility
 */
export async function verified(ctx, id, roles) {
  const { value } = await history(ctx, id);
  const tested = proof[/** @type {keyof typeof proof} */ (id)];
  /** @param {Role} role - Check to look up */
  const problem = role => {
    if (!tested?.[role]) {
      return 'Missing passing provider contract';
    }
    for (const result of [value.offline[role], value.live[role]]) {
      if (result?.version === VERSION && !result.ok) {
        return result.reason;
      }
    }
    return null;
  };
  return {
    conformance: value,
    roles: {
      ...roles,
      swarm: roles.swarm ?? problem('job'),
      orchestrator: roles.orchestrator ?? problem('orchestrator'),
    },
  };
}

/**
 * @param {FastifyInstance} app - API
 * @param {ModuleContext} ctx - Local node
 * @param {Detector} detector - CLI detection
 */
export function registerConformance(app, ctx, detector) {
  const running = new Set();
  app.post(
    '/providers/:id/conform',
    { preHandler: requireAdmin() },
    async request => {
      const { id } = validate(idParams, request.params);
      getProvider(id);
      const { role, live } = validate(conformBody, request.body);
      if (running.has(id)) {
        throw conflict(`Conformance already running for ${id}`);
      }
      running.add(id);
      try {
        const { conform, roles } = await import('./suite.mjs');
        const { key, value } = await history(ctx, id);
        const results = [];
        for (const check of roles) {
          if (role !== 'both' && role !== check) {
            continue;
          }
          const outcome = await conform(
            id,
            check,
            live ? { ctx, detector } : undefined
          );
          const result = { ...outcome, node: ctx.nodeId };
          value[live ? 'live' : 'offline'][check] = result;
          await ctx.services.kv.set(namespace, key, value);
          results.push(result);
        }
        return { results, conformance: value };
      } finally {
        running.delete(id);
      }
    }
  );
}
