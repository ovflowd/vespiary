import { unavailable } from '#core/errors.mjs';
import { getProvider } from '#providers/registry.mjs';

/** @import { Settings } from '#config/types.d.ts' */
/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ExecutorRuntime } from './types.d.ts' */

/**
 * Refuses a job whose CLI would send its prompt to a local model server that
 * is down or not one Vespiary uses.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} provider - The job's provider
 * @returns {Promise<void>}
 * @throws {VespiaryError} E_UNAVAILABLE, retryable: another node, or this one
 * later, may run it
 */
export const assertServer = async ({ ctx }, provider) => {
  const all = await ctx.services.settings.getAll();
  const problem = await getProvider(provider).serverProblem?.(
    all.providers[/** @type {keyof Settings['providers']} */ (provider)]
  );
  if (problem) {
    throw unavailable(problem);
  }
};
