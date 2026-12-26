import { perform } from './actions.mjs';

/** @import { JanitorPass } from './types.d.ts' */

/**
 * Archives shared and project memories that expired, repeat another or went
 * unused. Reports name ids only: whoever reads one may not read the memory.
 *
 * @param {JanitorPass} pass - The running pass
 * @param {number} days - How long a memory may go unused
 * @returns {Promise<void>}
 */
export const cleanMemories = async (pass, days) => {
  const { memories } = pass.services;
  const found = await memories.outdated(days);

  for (const { id, reason } of found) {
    await perform(
      pass,
      { what: 'memory', path: id, bytes: 0, note: `archive: ${reason}` },
      () => memories.retire(id, reason)
    );
  }
};
