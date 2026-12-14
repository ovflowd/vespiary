import { minimalEnv } from '#core/process.mjs';

import { DETECT_CACHE_TTL_MS } from './constants.mjs';
import { getProvider } from './registry.mjs';

/**
 * @import {
 *   DetectOptions,
 *   Detector,
 *   DetectorOptions,
 *   DetectResult,
 *   ProviderAdapter,
 *   ProviderSettings,
 * } from './types.d.ts'
 */

/**
 * What a cached detection depends on: the provider's command, backend and env,
 * and OpenCode's command, which Grok and Perplexity run on.
 *
 * @param {ProviderSettings} settings - The provider's settings
 * @param {Record<string, ProviderSettings>} providers - The `providers`
 * settings section
 * @returns {string} The cache key
 */
const cacheKey = (settings, providers) =>
  JSON.stringify([
    settings.command,
    settings.via,
    providers.opencode?.command,
    settings.env,
  ]);

/**
 * Runs an adapter's detection, reporting a crash as "not installed".
 *
 * @param {ProviderAdapter} adapter - The provider to detect
 * @param {DetectOptions} opts - Command, settings and environment
 * @returns {Promise<DetectResult>} What was found
 */
const safeDetect = async (adapter, opts) => {
  try {
    return await adapter.detect(opts);
  } catch (error) {
    return { installed: false, detail: /** @type {Error} */ (error).message };
  }
};

/**
 * Caches `detect()` per provider, so status pages and the executor do not
 * spawn version checks on every call.
 *
 * @param {DetectorOptions} [options] - Cache lifetime, base env, clock and
 * adapter lookup
 * @returns {Detector} The caching detector
 */
export const createDetector = (options = {}) => {
  const lookup = options.getProvider ?? getProvider;
  const ttlMs = options.ttlMs ?? DETECT_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  /** @type {Map<string, { at: number, key: string, result: Promise<DetectResult> }>} */
  const cache = new Map();

  return {
    /**
     * Detects a provider, from the cache while its settings are unchanged.
     *
     * @param {string} id - The provider id
     * @param {Record<string, ProviderSettings>} providers - The `providers`
     * settings section
     * @param {{ force?: boolean }} [opts] - `force` skips the cache
     * @returns {Promise<DetectResult>} What was found
     */
    detect(id, providers, opts = {}) {
      const adapter = lookup(id);
      const settings = providers[id] ?? {};
      const key = cacheKey(settings, providers);
      const hit = cache.get(id);
      if (!opts.force && hit?.key === key && now() - hit.at < ttlMs) {
        return hit.result;
      }

      const env = {
        ...minimalEnv(options.env ?? process.env),
        ...settings.env,
      };
      const result = safeDetect(adapter, {
        settings,
        allProviders: providers,
        env,
      });
      cache.set(id, { at: now(), key, result });

      return result;
    },
  };
};
