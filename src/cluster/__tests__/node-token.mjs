/** @import { TokenRole } from '#services/models.d.ts' */

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Creates an unscoped token for a test satellite.
 * @param {TestDaemon} primary - Daemon issuing the token
 * @param {string} label - Token label
 * @returns {Promise<{ id: string; token: string; role: TokenRole; label: string; expiresAt: number | null; }>}
 */
export const createNodeToken = (primary, label) =>
  primary.services.tokens.create({ label, role: 'node' });
