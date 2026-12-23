import { minimalEnv } from '#core/process.mjs';

import { DETECT_CACHE_TTL_MS } from './constants.mjs';
import { resolveLogin } from './login.mjs';
import { getProvider } from './registry.mjs';

/** @import { Account } from '#services/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/**
 * @import {
 *   DetectOptions,
 *   Detector,
 *   DetectorOptions,
 *   DetectResult,
 *   ProviderAdapter,
 *   ProviderSettings,
 *   ProviderStatus,
 *   StatusOptions,
 * } from './types.d.ts'
 */

/** @type {WeakMap<ModuleContext['config'], Detector>} */
const detectors = new WeakMap();

/**
 * Shares this daemon's detector, so a sign-in, an account test or a newly
 * installed CLI is seen at once by everything that asks for a status.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @param {Detector} detector - The detector
 */
export const registerDetector = (ctx, detector) => {
  detectors.set(ctx.config, detector);
};

/**
 * This daemon's shared detector.
 *
 * @param {Pick<ModuleContext, 'config'>} ctx - The daemon's configuration
 * @returns {Detector | undefined} The detector, once the providers module
 * started
 */
export const detectorOf = ctx => detectors.get(ctx.config);

/**
 * What a cached detection depends on: the provider's command, backend, env and
 * local server, and OpenCode's command, which Grok, Perplexity and local
 * models run on.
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
    settings.url,
    settings.serverUser,
    settings.model,
  ]);

/**
 * What a cached login status depends on beyond the detection: the provider's
 * enabled accounts, each with its auth kind and secret fingerprint, so a new,
 * removed, disabled or re-keyed account looks again.
 *
 * @param {string} id - The provider id
 * @param {Account[]} accounts - Every account
 * @param {string} home - VESPIARY_HOME
 * @returns {string} The accounts part of the cache key
 */
const accountsKey = (id, accounts, home) =>
  JSON.stringify([
    home,
    accounts
      .filter(account => account.provider === id && account.enabled)
      .map(account => [
        account.id,
        account.authKind,
        account.secret.fingerprint ?? account.secret.set,
      ]),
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
 * The environment detection runs in: the base env without secrets, plus the
 * provider's own variables from settings.
 *
 * @param {NodeJS.ProcessEnv} base - The daemon's environment
 * @param {ProviderSettings} settings - The provider's settings
 * @returns {Record<string, string>} The environment
 */
const detectEnv = (base, settings) => ({
  ...minimalEnv(base),
  ...settings.env,
});

/**
 * Whether a detected provider can sign in on this node, with its default home
 * or any enabled account, folded into its detection.
 *
 * @param {object} input - What to resolve
 * @param {ProviderAdapter} input.adapter - The provider
 * @param {Record<string, ProviderSettings>} input.providers - The `providers`
 * settings section
 * @param {NodeJS.ProcessEnv} input.base - The daemon's environment
 * @param {StatusOptions} input.opts - The accounts and VESPIARY_HOME
 * @param {Promise<DetectResult>} input.detection - The default-home
 * detection, maybe still running
 * @returns {Promise<ProviderStatus>} The detection and the login
 */
const resolveStatus = async ({ adapter, providers, base, opts, detection }) => {
  const settings = providers[adapter.id] ?? {};
  const detected = await detection;
  /**
   * Detects again with an account's variables on top of the usual env.
   *
   * @param {Record<string, string>} env - The account's variables
   * @returns {Promise<DetectResult>} What was found
   */
  const detectWith = env =>
    safeDetect(adapter, {
      settings,
      allProviders: providers,
      env: { ...detectEnv(base, settings), ...env },
    });
  const login = await resolveLogin({
    adapter,
    detected,
    accounts: opts.accounts,
    home: opts.home,
    detectWith,
  });

  return {
    detected: { ...detected, authenticated: login.authenticated },
    login,
  };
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
  const base = options.env ?? process.env;
  /** @type {Map<string, { at: number, key: string, result: Promise<DetectResult> }>} */
  const cache = new Map();
  /** @type {Map<string, { at: number, key: string, result: Promise<ProviderStatus> }>} */
  const statusCache = new Map();

  /**
   * Detects a provider, from the cache while its settings are unchanged.
   *
   * @param {string} id - The provider id
   * @param {Record<string, ProviderSettings>} providers - The `providers`
   * settings section
   * @param {{ force?: boolean }} [opts] - `force` skips the cache
   * @returns {Promise<DetectResult>} What was found
   */
  const detect = (id, providers, opts = {}) => {
    const adapter = lookup(id);
    const settings = providers[id] ?? {};
    const key = cacheKey(settings, providers);
    const hit = cache.get(id);
    if (!opts.force && hit?.key === key && now() - hit.at < ttlMs) {
      return hit.result;
    }

    const result = safeDetect(adapter, {
      settings,
      allProviders: providers,
      env: detectEnv(base, settings),
    });
    cache.set(id, { at: now(), key, result });

    return result;
  };

  return {
    detect,

    /**
     * Detects a provider and its login, from the cache while its settings
     * and accounts are unchanged.
     *
     * @param {string} id - The provider id
     * @param {Record<string, ProviderSettings>} providers - The `providers`
     * settings section
     * @param {StatusOptions} opts - The accounts, VESPIARY_HOME, `force`
     * and how young a status `force` still reuses
     * @returns {Promise<ProviderStatus>} The detection and the login
     */
    status(id, providers, opts) {
      const key = JSON.stringify([
        cacheKey(providers[id] ?? {}, providers),
        accountsKey(id, opts.accounts, opts.home),
      ]);
      const hit = statusCache.get(id);
      const age = hit?.key === key ? now() - hit.at : Infinity;
      const maxAge = opts.force ? (opts.refreshFloorMs ?? 0) : ttlMs;
      if (hit && age < maxAge) {
        return hit.result;
      }

      const result = resolveStatus({
        adapter: lookup(id),
        providers,
        base,
        opts,
        detection: detect(id, providers, { force: opts.force }),
      });
      statusCache.set(id, { at: now(), key, result });

      return result;
    },

    /**
     * Forgets a provider's detection, so the next look runs the CLI again.
     *
     * @param {string} [id] - The provider id, or every provider
     */
    invalidate(id) {
      if (id === undefined) {
        cache.clear();
        statusCache.clear();

        return;
      }

      cache.delete(id);
      statusCache.delete(id);
    },
  };
};
