import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { DAY_MS } from '#core/constants.mjs';
import { conflict } from '#core/errors.mjs';
import { HARDENED_GIT } from '#executor/constants.mjs';
import { commitById, git, gitTry } from '#executor/git.mjs';
import { isolatedEnv } from '#executor/publish.mjs';

import { digest } from '../queue/policy.mjs';

/** @typedef {{name:string,commit:{sha:string}}} Tip */
/** @import {GitOptions} from '#executor/types.d.ts' */
/** Also the branch of a later round. */
export const jobName = /^vespiary\/j_[a-z0-9]{22}(?:-r[1-9]\d*)?$/;
const prefix = 'refs/vespiary/recovery';
const flags = [...HARDENED_GIT, '-c', 'http.followRedirects=false'];

/** Keep recovery objects outside worker repositories and their remotes.
 * @param {string} home - Daemon home
 * @param {{id:string,source:string}} project - Source identity
 * @param {Record<string,string>} env - Scoped credentials
 * @returns {Promise<{ cwd: string; env: Record<string, string>; }>}
 * Git options scoped to the daemon's recovery object store.
 */
export async function archive(home, project, env) {
  const cwd = join(
    home,
    'branch-archive',
    digest(JSON.stringify([project.id, project.source]))
  );
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const options = {
    cwd,
    env: isolatedEnv({ PATH: process.env.PATH ?? '/usr/bin', ...env }),
  };
  await git(['init', '--bare', '--template=', '--quiet'], options);
  return options;
}

/** @param {GitOptions} options - Local archive
 * @param {string} url - Remote
 * @param {string|null} target - Branch, or null for the remote HEAD
 * @returns {Promise<string | undefined>}
 * Undefined when the response names another ref or has an invalid object ID.
 */
export async function targetTip(options, url, target) {
  const ref = target === null ? 'HEAD' : `refs/heads/${target}`;
  const output = await git(
    [...flags, 'ls-remote', '--symref', '--', url, ref],
    options
  );
  const lines = output
    .trim()
    .split('\n')
    .filter(row => row.endsWith(`\t${ref}`));
  if (target !== null && lines.length !== 1) {
    return;
  }
  const tip = lines.at(-1)?.split('\t')[0];
  return tip && /^[a-f0-9]{40}$/.test(tip) ? tip : undefined;
}

/** @param {GitOptions} options - Local archive
 * @param {string} url - Remote
 * @param {string[]} refs - Pinned objects or refspecs */
export async function fetchTips(options, url, refs) {
  await git(
    [
      ...flags,
      'fetch',
      '--atomic',
      '--no-tags',
      '--no-write-fetch-head',
      '--',
      url,
      ...refs,
    ],
    options
  );
}

/** @param {GitOptions} options - Local archive
 * @param {string} url - Remote
 * @param {Tip[]} tips - Confirmed names
 * @param {number} now - Deletion time */
export async function preserve(options, url, tips, now) {
  await fetchTips(
    options,
    url,
    tips.map(
      ({ name, commit }) =>
        `${commit.sha}:${prefix}/${now + 30 * DAY_MS}/${name}`
    )
  );
}

/**
 * @param {GitOptions} options - Local archive
 * @returns {Promise<{ name: string; sha: string; expires: number; ref: string; }[]>}
 * Parsed recovery refs with their original commit and retention deadline.
 */
async function records(options) {
  const raw = await git(
    ['for-each-ref', '--format=%(objectname) %(refname)', prefix],
    options
  );
  return raw
    .trim()
    .split('\n')
    .flatMap(line => {
      const [sha, ref] = line.split(' ');
      const [, , , time, ...parts] = ref?.split('/') ?? [];
      const name = parts.join('/');
      const expires = Number(time);
      return jobName.test(name) && Number.isSafeInteger(expires)
        ? [{ name, sha, expires, ref }]
        : [];
    });
}

/** @param {GitOptions} options - Local archive
 * @param {number} now - Current time
 * @returns {Promise<{ name: string; sha: string; expires: number; }[]>}
 * Unexpired recovery entries, deduplicated by branch name.
 */
export async function recoverable(options, now) {
  const rows = await records(options);
  return [
    ...new Map(
      rows
        .filter(r => r.expires > now)
        .toSorted((a, b) => a.expires - b.expires)
        .map(({ name, sha, expires }) => [name, { name, sha, expires }])
    ).values(),
  ];
}

/** Atomic leases reject a moved tip or a restore over an existing branch.
 * @param {GitOptions} options - Local archive
 * @param {string} url - Remote
 * @param {Tip[]} tips - Verified refs
 * @param {boolean} [restore] - Recreate absent branches */
export async function pushTips(options, url, tips, restore = false) {
  const leases = [],
    specs = [];
  for (const {
    name,
    commit: { sha },
  } of tips) {
    if (!jobName.test(name) || !/^[a-f0-9]{40}$/.test(sha)) {
      throw conflict('Invalid job branch');
    }
    const ref = `refs/heads/${name}`;
    leases.push(`--force-with-lease=${ref}:${restore ? '' : sha}`);
    specs.push(`${restore ? commitById(sha) : ''}:${ref}`);
  }
  await git(
    [
      ...flags,
      'push',
      '--atomic',
      '--porcelain',
      ...leases,
      '--',
      url,
      ...specs,
    ],
    options
  );
}

/** @param {string} home - Node home
 * @param {number} now - Janitor pass time */
export async function expireArchives(home, now) {
  const root = join(home, 'branch-archive');
  const dirs = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  for (const dir of dirs) {
    if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(dir.name)) {
      continue;
    }
    const cwd = join(root, dir.name);
    const options = {
      cwd,
      env: isolatedEnv({ PATH: process.env.PATH ?? '/usr/bin' }),
    };
    // A damaged archive must not stop the rest of the disk cleanup.
    const rows = await records(options).catch(() => []);
    for (const row of rows) {
      if (row.expires <= now) {
        await gitTry(['update-ref', '-d', row.ref, row.sha], options);
      }
    }
  }
}
