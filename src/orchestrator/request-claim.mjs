import { conflict } from '#core/errors.mjs';

import { CLAIM_PREFIX } from './constants.mjs';
import { orchestratorOfScope } from './instances.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { Services } from '#services/types.d.ts' */

/**
 * Respect a request's active claim when acting as an orchestrator.
 * @param {Pick<Services, 'leases'>} services - Request leases
 * @param {Clock} clock - Lease clock
 * @param {{role: string, scope?: string|null}} auth - Authenticated caller
 * @param {string} id - Request
 */
export const assertRequestClaim = async (services, clock, auth, id) => {
  if (auth.role !== 'orchestrator') {
    return;
  }
  const claim = await services.leases.get(`${CLAIM_PREFIX}request:${id}`);
  if (
    claim &&
    claim.expiresAt > clock.now() &&
    claim.holder !== orchestratorOfScope(auth.scope)
  ) {
    throw conflict(
      `request ${id} is handled by orchestrator ${claim.holder}; leave it to them`
    );
  }
};
