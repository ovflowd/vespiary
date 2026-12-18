import { z } from 'zod';

import { unavailable } from '#core/errors.mjs';

import {
  GITHUB_API,
  GITHUB_LIMIT_FALLBACK_MS,
  LATEST_TTL_MS,
  NODE_DIST_INDEX,
  NPM_REGISTRY,
  RELEASES_PAGE,
  VESPIARY_REPO,
} from './constants.mjs';
import { compareVersions, lineOf } from './versions.mjs';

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
const githubReleases = z.array(z.unknown()).max(RELEASES_PAGE);
const githubListedRelease = z.object({
  tag_name: VERSION,
  draft: z.boolean().default(false),
  prerelease: z.boolean().default(false),
});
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
 * Asks GitHub's API. The call is unauthenticated, so it shares the address's
 * 60 requests an hour: a limited answer throws with the time it may ask
 * again, and a successful one that spent the limit carries that time too.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {string} url - The API URL
 * @param {number} now - The time
 * @returns {Promise<{ body: unknown, retryAt: number | null } | null>} The
 * answer, null for a 404
 */
const githubGet = async (deps, url, now) => {
  const response = await deps.fetchResponse(url);

  if (response.status === 404) {
    return null;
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

  const retryAt =
    response.headers['x-ratelimit-remaining'] === '0'
      ? githubRetryAt(response, now)
      : null;

  return { body: response.body, retryAt };
};

/**
 * A lookup's answer, with the time GitHub asked to wait when it did.
 *
 * @param {string | null} version - The version found
 * @param {number | null} retryAt - When GitHub may be asked again
 * @param {{ stable?: string | null }} [extra] - The latest release, for a line
 * @returns {LatestLookup} The answer
 */
const lookupOf = (version, retryAt, extra = {}) =>
  retryAt ? { version, ...extra, retryAt } : { version, ...extra };

/**
 * A repository's latest GitHub release, which is never a draft or a
 * pre-release.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {number} now - The time
 * @param {string} repo - Such as `ovflowd/vespiary`
 * @returns {Promise<LatestLookup>} The version, null when nothing is released
 * yet (GitHub answers 404)
 */
export const githubLatest = async (deps, now, repo) => {
  const answer = await githubGet(
    deps,
    `${GITHUB_API}/repos/${repo}/releases/latest`,
    now
  );

  if (!answer) {
    return { version: null };
  }

  const version = githubRelease.parse(answer.body).tag_name.replace(/^v/, '');

  return lookupOf(version, answer.retryAt);
};

/**
 * Vespiary's latest release. Vespiary is not on npm.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {number} now - The time
 * @returns {Promise<LatestLookup>} The version, null when nothing is released
 * yet
 */
export const vespiaryLatest = (deps, now) =>
  githubLatest(deps, now, VESPIARY_REPO);

/**
 * The newest of some versions.
 *
 * @param {string[]} versions - The versions
 * @returns {string | null} The newest, null when there are none
 */
const newest = versions => versions.toSorted(compareVersions).at(-1) ?? null;

/**
 * What a node on a Vespiary prerelease can move to: the newest of the
 * releases and of the prereleases of its own line (`0.3.0-rc.2` and `0.3.0`
 * for `0.3.0-rc.1`), with the latest release beside it. Prereleases of other
 * lines are never offered.
 *
 * @param {UpdatesDeps} deps - The fetcher
 * @param {number} now - The time
 * @param {string} line - The installed line, such as `0.3.0`
 * @returns {Promise<LatestLookup>} The version and the latest release, null
 * when there are none
 */
export const vespiaryLineLatest = async (deps, now, line) => {
  const answer = await githubGet(
    deps,
    `${GITHUB_API}/repos/${VESPIARY_REPO}/releases?per_page=${RELEASES_PAGE}`,
    now
  );
  // One release with a tag that is no version (a test tag, say) is skipped,
  // not the whole lookup failed.
  const releases = githubReleases.parse(answer?.body ?? []).flatMap(entry => {
    const release = githubListedRelease.safeParse(entry);

    return release.success && !release.data.draft
      ? [
          {
            version: release.data.tag_name.replace(/^v/, ''),
            prerelease: release.data.prerelease,
          },
        ]
      : [];
  });
  const stable = newest(
    releases.filter(release => !release.prerelease).map(r => r.version)
  );
  const version = newest(
    releases
      .filter(
        release => !release.prerelease || lineOf(release.version) === line
      )
      .map(release => release.version)
  );

  return lookupOf(version, answer?.retryAt ?? null, { stable });
};

/**
 * What a lookup found, as the cache keeps it.
 *
 * @param {string | null | LatestLookup} found - The lookup's answer
 * @param {number} now - The time
 * @returns {LatestVersion} The answer
 */
const foundAnswer = (found, now) => {
  const { version, retryAt, stable } =
    found !== null && typeof found === 'object' ? found : { version: found };

  return {
    version,
    at: now,
    ...(stable === undefined ? {} : { stable }),
    ...(retryAt === undefined ? {} : { retryAt }),
  };
};

/**
 * A failed lookup, as the cache keeps it: the last versions known, with the
 * error and when to ask again.
 *
 * @param {LatestVersion | undefined} known - The last answer
 * @param {Error & { retryAt?: number }} error - Why it failed
 * @param {number} now - The time
 * @returns {LatestVersion} The answer
 */
const failedAnswer = (known, error, now) => ({
  version: known?.version ?? null,
  at: now,
  error: error.message,
  ...(known?.stable === undefined ? {} : { stable: known.stable }),
  ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
});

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

    answer = foundAnswer(found, now);
  } catch (error) {
    answer = failedAnswer(
      known,
      /** @type {Error & { retryAt?: number }} */ (error),
      now
    );
  }

  cache[key] = answer;

  return answer;
};
