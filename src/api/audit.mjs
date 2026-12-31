import { z } from 'zod';

import { authOf } from './auth/caller.mjs';

/** @import { FastifyRequest } from 'fastify' */
/** @import { Services } from '#services/types.d.ts' */
/** @import { AuditEntry } from './types.d.ts' */

/**
 * Records an audit row for a mutation made through the API.
 *
 * @param {Services} services - The service layer
 * @param {FastifyRequest} request - The request that made the change
 * @param {AuditEntry} entry - The action, its target and details
 * @returns {Promise<void>}
 */
export const audit = async (services, request, entry) => {
  const { actor, via, personId, tokenId } = authOf(request);

  await services.audit.record({
    actor,
    actorPersonId: personId,
    tokenId,
    via,
    action: entry.action,
    target: entry.target ?? null,
    data: entry.data,
  });
};

const batchHeader = z
  .string()
  .regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/[1-9]\d{0,7}$/);
/**
 * Client correlation only. Each successful audit target identifies the actual
 * record changed, even when a batch stops partway through.
 * @param {FastifyRequest} request - Individual authorized command
 * @returns {{ id: string, requested: number } | undefined}
 * The batch id and total number of requested items, when supplied.
 */
export function batchAudit(request) {
  const parsed = batchHeader.safeParse(request.headers?.['x-vespiary-batch']);
  if (!parsed.success) {
    return undefined;
  }
  const [id, count] = parsed.data.split('/');
  return { id, requested: Number(count) };
}
