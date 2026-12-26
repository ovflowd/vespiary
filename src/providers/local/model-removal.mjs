import { unavailable } from '#core/errors.mjs';
import { scrubText } from '#services/logs/redaction.mjs';

import { REMOVE_TIMEOUT_MS } from './constants.mjs';

/**
 * Removes an Ollama model. One that is not there was removed already, so a
 * call sent twice does not fail.
 *
 * @param {string} url - Ollama's origin
 * @param {string} model - The model
 * @param {typeof fetch} fetcher - The fetch implementation
 * @returns {Promise<{ removed: boolean }>} Whether it was there
 */
export const removeOllama = async (url, model, fetcher) => {
  const response = await fetcher(`${url}/api/delete`, {
    redirect: 'error',
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(REMOVE_TIMEOUT_MS),
  });

  if (response.status === 404) {
    return { removed: false };
  }

  if (!response.ok) {
    const text = await response.text();

    throw unavailable(
      `Ollama refused to remove ${model}: ${scrubText(text) || response.status}`
    );
  }

  return { removed: true };
};
