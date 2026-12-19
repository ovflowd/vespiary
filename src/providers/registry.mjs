import { notFound } from '#core/errors.mjs';

import { createClaudeAdapter } from './claude/index.mjs';
import { createCodexAdapter } from './codex/index.mjs';
import { createCopilotAdapter } from './copilot/index.mjs';
import { createGrokAdapter } from './grok/index.mjs';
import { createMlxAdapter, createOllamaAdapter } from './local/index.mjs';
import { createOpencodeAdapter } from './opencode/index.mjs';
import { createPerplexityAdapter } from './perplexity/index.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { ProviderAdapter } from './types.d.ts' */

const ADAPTERS = Object.freeze([
  createClaudeAdapter(),
  createCodexAdapter(),
  createOpencodeAdapter(),
  createGrokAdapter(),
  createCopilotAdapter(),
  createPerplexityAdapter(),
  createOllamaAdapter(),
  createMlxAdapter(),
]);

/**
 * Every adapter Vespiary ships.
 *
 * @returns {ProviderAdapter[]} The adapters, in a stable order
 */
export const listProviders = () => [...ADAPTERS];

/**
 * Looks an adapter up by provider id.
 *
 * @param {string} id - The provider id
 * @returns {ProviderAdapter} The adapter
 * @throws {VespiaryError} E_NOT_FOUND for an unknown id
 */
export const getProvider = id => {
  const adapter = ADAPTERS.find(candidate => candidate.id === id);
  if (!adapter) {
    throw notFound(`unknown provider ${JSON.stringify(id)}`);
  }

  return adapter;
};

/** @param {string} id - Provider whose login alone may be insufficient */
export const requiresVerification = id =>
  id === 'grok' || getProvider(id).experimental === true;
