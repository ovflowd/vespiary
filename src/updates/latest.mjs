import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';

import {
  GITHUB_API,
  GITHUB_LIMIT_FALLBACK_MS,
  LATEST_TTL_MS,
  NODE_DIST_INDEX,
  NPM_REGISTRY,
  VESPIARY_REPO,
} from './constants.mjs';

/**
 * @import {
 *   JsonResponse,
 *   LatestCache,
 *   LatestLookup,
 *   LatestVersion,
 *   UpdatesDeps,
 * } from './types.d.ts'
 */

const VERSION = z
  .string()
  .min(1)
  .max(64)
  .regex(/^v?\d+\.\d+\.\d+[\w.+-]*$/);

const npmManifest = z.object({ version: VERSION });
const githubRelease = z.object({ tag_name: VERSION });
const nodeIndex = z.array(z.object({ version: VERSION })).max(5000);

/**
 * The latest version of an npm package, from its `latest` dist-tag.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {string} name - The package, scoped or not
 * @returns {Promise<string>} The version
 */
export const npmLatest = async (deps, name) => {
  const body = await deps.fetchJson(`${NPM_REGISTRY}/${name}/latest`);

  return npmManifest.parse(body).version;
};

/**
 * The newest Node.js release of the major line that runs Vespiary: the line's
 * security fixes, not a jump to another major.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {number} major - The major version, e.g. 24
 * @returns {Promise<string | null>} The version without the `v`, or null
 */
export const nodeLatest = async (deps, major) => {
  const body = await deps.fetchJson(NODE_DIST_INDEX);
  const release = nodeIndex
    .parse(body)
    .find(entry => entry.version.startsWith(`v${major}.`));

  return release ? release.version.slice(1) : null;
};

/**
 * When GitHub lets this address ask again, from a limited answer's headers:
 * the reset of a spent primary limit, else `retry-after`, else a minute, as
 * GitHub asks of a secondary limit that names no time.
 *
 * @param {JsonResponse} response - The answer
 * @param {number} now - The time
 * @returns {number | null} The time, or null when the answer is not limited
 */
export const githubRetryAt = (response, now) => {
  const { headers } = response;
  const reset = Number(headers['x-ratelimit-reset']);

  if (headers['x-ratelimit-remaining'] === '0' && reset > 0) {
    return Math.max(reset * 1000, now);
  }

  const after = Number(headers['retry-after']);

  if (after >= 0 && headers['retry-after'] !== undefined) {
    return now + after * 1000;
  }

  return response.status === 403 || response.status === 429
    ? now + GITHUB_LIMIT_FALLBACK_MS
    : null;
};

/**
 * Vespiary's latest release, from GitHub's latest release, which is never a
 * draft or a pre-release. Vespiary is not on npm. The call is unauthenticated,
 * so it shares the address's 60 requests an hour: a limited answer throws with
 * the time it may ask again, and a successful one that spent the limit carries
 * that time too.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {number} now - The time
 * @returns {Promise<LatestLookup>} The version, null when nothing is released
 * yet (GitHub answers 404)
 */
export const vespiaryLatest = async (deps, now) => {
  const url = `${GITHUB_API}/repos/${VESPIARY_REPO}/releases/latest`;
  const response = await deps.fetchResponse(url);

  if (response.status === 404) {
    return { version: null };
  }

  if (response.status === 403 || response.status === 429) {
    const retryAt = /** @type {number} */ (githubRetryAt(response, now));

    throw Object.assign(
      unavailable(
        `GitHub's rate limit: asking again after ${new Date(retryAt).toISOString()}`
      ),
      { retryAt }
    );
  }

  if (response.status !== 200) {
    throw unavailable(`${url} answered ${response.status}`);
  }

  const version = githubRelease.parse(response.body).tag_name.replace(/^v/, '');
  const retryAt =
    response.headers['x-ratelimit-remaining'] === '0'
      ? githubRetryAt(response, now)
      : null;

  return retryAt ? { version, retryAt } : { version };
};

/**
 * Looks one source up, or reuses the cached answer while it is fresh. A failed
 * lookup is kept too (with its error), so an offline node does not retry on
 * every scan. A source that asked to wait (`retryAt`) is not asked before
 * then, not even when forced.
 *
 * @param {LatestCache} cache - The cached answers, updated in place
 * @param {{ key: string, now: number, force: boolean }} entry - The source
 * key, the time and whether to ignore the cache
 * @param {() => Promise<string | null | LatestLookup>} lookup - Asks the
 * source
 * @returns {Promise<LatestVersion>} The answer
 */
export const cachedLatest = async (cache, { key, now, force }, lookup) => {
  const known = cache[key];
  const waiting = known?.retryAt !== undefined && now < known.retryAt;

  if (known && (waiting || (!force && now - known.at < LATEST_TTL_MS))) {
    return known;
  }

  /** @type {LatestVersion} */
  let answer;

  try {
    const found = await lookup();
    const { version, retryAt } =
      found !== null && typeof found === 'object' ? found : { version: found };

    answer =
      retryAt === undefined
        ? { version, at: now }
        : { version, at: now, retryAt };
  } catch (error) {
    const { message, retryAt } = /** @type {Error & { retryAt?: number }} */ (
      error
    );

    answer = {
      version: known?.version ?? null,
      at: now,
      error: message,
      ...(retryAt === undefined ? {} : { retryAt }),
    };
  }

  cache[key] = answer;

  return answer;
};
