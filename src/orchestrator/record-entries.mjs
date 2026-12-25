import { hasErrorCode } from '#core/errors.mjs';

/** @import { UsageEntry } from '#providers/types.d.ts' */
/** @import { OrchestratorRuntime } from './runtime.mjs' */

/**
 * Skip rejected entries so they cannot stall the transcript cursor. Let
 * storage errors roll back the batch for retry.
 *
 * @param {OrchestratorRuntime} runtime - The orchestrator recording usage
 * @param {UsageEntry[]} entries - The provider's usage
 * @param {Parameters<OrchestratorRuntime['recordUsage']>[1]} source - Session defaults
 * @returns {Promise<UsageEntry[]>} Entries to include in the daily tally
 */
export const recordEntries = async (runtime, entries, source) => {
  const recorded = [];
  for (const entry of entries) {
    try {
      await runtime.services.usage.record({
        provider: source.provider,
        accountId: source.accountId,
        model: entry.model ?? source.model,
        effort: source.effort ?? runtime.session?.effort,
        role: 'orchestrator',
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        reasoningTokens: entry.reasoningTokens,
        costUsd: entry.costUsd,
      });
      recorded.push(entry);
    } catch (error) {
      if (!hasErrorCode(error, 'E_INVALID')) {
        throw error;
      }
      runtime.log.warn(
        { err: error },
        'skipping invalid orchestrator usage entry'
      );
    }
  }

  return recorded;
};
