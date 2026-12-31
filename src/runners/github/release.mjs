import { createHash } from 'node:crypto';
import { chmod, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { conflict, invalid, unavailable } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';

import { GITHUB_WEB } from '../constants.mjs';
import {
  DOWNLOAD_HOSTS,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
} from './constants.mjs';
import { runnerDownload } from './registrar.mjs';

/**
 * @import {
 *   FetchFn,
 *   GithubClient,
 *   GithubScope,
 *   RunnerDownload,
 * } from './types.d.ts'
 */

/** Redirects followed at most; each must stay on a GitHub download host. */
const MAX_REDIRECTS = 5;

/** Versions kept in the cache: the current one and the one before. */
const KEEP_VERSIONS = 2;

/**
 * The runner cache of an install: verified, extracted runners by version,
 * and `current`, the version new slots copy.
 *
 * @param {string} root - The runners root
 * @returns {{ dir: string, current: string }} The paths
 */
export const cachePaths = root => ({
  dir: join(root, 'ci', 'cache'),
  current: join(root, 'ci', 'cache', 'current'),
});

/**
 * The version slots start from, or null before the first download.
 *
 * @param {string} root - The runners root
 * @returns {Promise<string | null>} The version
 */
export const cachedVersion = async root => {
  const text = await readTextFile(cachePaths(root).current);
  const version = text?.trim() ?? '';

  return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
};

/**
 * Fetches a URL, following redirects only to GitHub's download hosts.
 *
 * @param {FetchFn} fetchFn - fetch
 * @param {string} url - The archive's URL
 * @param {readonly string[]} hosts - Hosts it may come from
 * @returns {Promise<Response>} The final answer
 */
const fetchArchive = async (fetchFn, url, hosts) => {
  let next = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(next);
    const local = parsed.hostname === '127.0.0.1';

    if (
      !hosts.includes(parsed.hostname) ||
      (parsed.protocol !== 'https:' && !local)
    ) {
      throw conflict(`refusing to download the runner from ${parsed.host}`);
    }

    const response = await fetchFn(next, {
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    const location = response.headers.get('location');

    if (response.status >= 300 && response.status < 400 && location) {
      next = new URL(location, next).toString();
      continue;
    }

    if (!response.ok || !response.body) {
      throw unavailable(`runner download answered ${response.status}`);
    }

    return response;
  }

  throw unavailable('runner download redirected too often');
};

/**
 * Streams an answer to a file and hashes it, within a size limit.
 *
 * @param {Response} response - The answer
 * @param {string} path - The file
 * @returns {Promise<string>} The SHA-256, hex
 */
const saveHashed = async (response, path) => {
  const hash = createHash('sha256');
  const file = await open(path, 'w', 0o644);
  let size = 0;

  try {
    // @ts-ignore: a web ReadableStream is async iterable in Node.js.
    for await (const chunk of response.body) {
      size += chunk.length;

      if (size > MAX_DOWNLOAD_BYTES) {
        throw conflict('the runner archive is larger than expected');
      }

      hash.update(chunk);
      await file.write(chunk);
    }
  } finally {
    await file.close();
  }

  return hash.digest('hex');
};

/**
 * Removes versions beyond the newest few, leaving `current` alone.
 *
 * @param {string} dir - The cache
 * @param {string} keep - The current version
 * @returns {Promise<void>}
 */
const prune = async (dir, keep) => {
  const entries = await readdir(dir);
  const versions = entries
    .filter(name => /^\d+\.\d+\.\d+$/.test(name) && name !== keep)
    .toSorted((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
    );

  for (const old of versions.slice(KEEP_VERSIONS - 1)) {
    await rm(join(dir, old), { recursive: true, force: true });
  }
};

/**
 * Extracts a runner archive and opens it to the slots' group: they read the
 * cache through it, whatever the daemon's umask, and nobody else does. Not
 * setgid, as the cache is: a slot's unit may not copy such a directory.
 *
 * @param {string} archive - The verified archive
 * @param {string} staging - Where it goes
 * @param {NodeJS.ProcessEnv} env - The environment for `tar` and `chmod`
 * @returns {Promise<void>}
 */
const unpack = async (archive, staging, env) => {
  const options = { env: minimalEnv(env), timeoutMs: DOWNLOAD_TIMEOUT_MS };
  const steps = [
    ['tar', ['-xzf', archive, '-C', staging, '--no-same-owner']],
    ['chmod', ['-R', 'g+rX,g-ws,o-rwx', staging]],
  ];

  for (const [command, args] of /** @type {[string, string[]][]} */ (steps)) {
    const result = await runCommand(command, args, options);

    if (result.code !== 0) {
      throw unavailable(`unpacking the runner: ${commandFailure(result)}`);
    }
  }
};

/**
 * The one address a satellite fetches a runner from: the actions/runner
 * release of that version, for the archive of its own architecture. What
 * the primary sends is checked against it, so a primary cannot point a node
 * at another repository's assets.
 *
 * @param {{ version: string, filename: string, sha256: string }} release
 * - What the primary read from GitHub
 * @param {string} arch - The node's architecture
 * @returns {RunnerDownload} The download
 */
export const pinnedDownload = (release, arch) => {
  const filename = `actions-runner-linux-${arch}-${release.version}.tar.gz`;

  if (release.filename !== filename) {
    throw invalid(
      `runner ${release.filename} is not ${filename}, the archive for this node`
    );
  }

  return {
    ...release,
    url: `${GITHUB_WEB}/actions/runner/releases/download/v${release.version}/${filename}`,
  };
};

/**
 * Puts a runner archive GitHub listed into the cache, unless it is there
 * already: downloads it from GitHub's download hosts only, refuses it unless
 * its SHA-256 matches the listed one, extracts it and points `current` at
 * it. A satellite runs this with the listing its primary read for it, so it
 * needs no GitHub credential.
 *
 * @param {string} root - The runners root
 * @param {RunnerDownload} download - The archive and its checksum
 * @param {{ fetch: FetchFn, downloadHosts?: readonly string[],
 * env?: NodeJS.ProcessEnv }} deps - fetch, the allowed hosts, and the
 * environment for `tar`
 * @returns {Promise<string>} The version in the cache
 */
export const installRunner = async (root, download, deps) => {
  const { dir, current } = cachePaths(root);
  const target = join(dir, download.version);
  const marker = join(target, '.vespiary-sha256');
  const verified = await readTextFile(marker);

  if (verified?.trim() !== download.sha256) {
    await mkdir(dir, { recursive: true, mode: 0o750 });

    const archive = join(dir, `.${download.filename}.part`);
    const staging = join(dir, `.${download.version}.tmp`);

    await rm(staging, { recursive: true, force: true });

    try {
      const response = await fetchArchive(
        deps.fetch,
        download.url,
        deps.downloadHosts ?? DOWNLOAD_HOSTS
      );
      const sha256 = await saveHashed(response, archive);

      if (sha256 !== download.sha256) {
        throw conflict(
          `runner ${download.version} does not match GitHub's SHA-256: refusing it`
        );
      }

      await mkdir(staging, { mode: 0o755 });

      await unpack(archive, staging, deps.env ?? process.env);

      await writeFileAtomic(join(staging, '.vespiary-sha256'), `${sha256}\n`, {
        mode: 0o644,
      });
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } finally {
      await rm(archive, { force: true });
      await rm(staging, { recursive: true, force: true });
    }
  }

  const before = await cachedVersion(root);

  if (before !== download.version) {
    await writeFileAtomic(current, `${download.version}\n`, { mode: 0o640 });
    // The daemon's UMask=0077 narrows the mode open() gets, and every slot
    // reads this file first: set it again so a new runner version does not
    // take all slots out of service.
    await chmod(current, 0o640);
  }

  await prune(dir, download.version);

  return download.version;
};

/**
 * Makes sure the newest runner GitHub offers for this scope is in the cache
 * (`installRunner`). The daemon owns the cache; slot users only read it.
 *
 * @param {{ root: string, client: GithubClient, scope: GithubScope,
 * arch: string }} input - The install root, the pool's client and scope,
 * and the architecture
 * @param {{ fetch: FetchFn, downloadHosts?: readonly string[],
 * env?: NodeJS.ProcessEnv }} deps - fetch, the allowed hosts, and the
 * environment for `tar`
 * @returns {Promise<string>} The version in the cache
 */
export const ensureRunner = async (input, deps) => {
  const download = await runnerDownload(input.client, input.scope, input.arch);
  const version = await installRunner(input.root, download, deps);

  return version;
};
