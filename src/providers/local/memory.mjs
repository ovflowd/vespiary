import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';

import { localFetch, serverOf } from './local-fetch.mjs';
import { modelRequest } from './protocol.mjs';
import { LOCAL_RUNTIMES } from './runtimes.mjs';

/** @import {SettingsService} from '#services/types.d.ts' */

/** The hosts memories may go to. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const local = z.object({
  remote_model: z.never().optional(),
  remote_host: z.never().optional(),
  modelfile: z.string().regex(/^FROM\s+.*blobs[/\\]sha256[-:]/im),
});

/**
 * Require a pulled model backed by local weights. Ollama can also proxy
 * cloud models under local aliases, so a loopback URL alone isn't enough.
 * @param {SettingsService} settings - Provider configuration
 * @param {string} model - Marketplace model name
 * @returns {Promise<((endpoint: string, data: object) => Promise<unknown>) |
 * null>} A local inference caller, or null when locality cannot be confirmed.
 */
export const memoryModel = async (settings, model) => {
  const { ollama } = await settings.get('providers');
  const server = serverOf(LOCAL_RUNTIMES.ollama, ollama);
  const { url } = server;
  if (
    !ollama.enabled ||
    !LOOPBACK.has(new URL(url).hostname) ||
    /cloud/i.test(model) ||
    !modelRequest.shape.model.safeParse(model).success
  ) {
    return null;
  }
  const fetcher = localFetch(server);
  const installed = await LOCAL_RUNTIMES.ollama.listModels(url, fetcher);
  if (!installed.some(m => m.name === model || m.name === `${model}:latest`)) {
    return null;
  }
  /** Never forward private input on redirects.
   * @param {string} endpoint - Ollama operation
   * @param {object} data - Operation arguments
   * @returns {Promise<unknown>} The inference server's decoded response.
   */
  const call = async (endpoint, data) => {
    const response = await fetcher(`${url}/api/${endpoint}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(endpoint === 'generate' ? 30000 : 5000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...data, model, stream: false }),
    });
    if (!response.ok) {
      throw unavailable('Local memory model unavailable');
    }
    return response.json();
  };
  const details = await call('show', {});
  return local.safeParse(details).success ? call : null;
};
