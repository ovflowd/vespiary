import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { safeSource } from '#git/remote.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT } from './constants.mjs';
import { git, gitEnvironmentFrom, gitTry, recoveryName } from './git.mjs';
import { repositoryIdentity } from './publish.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {TunnelHub} from '#cluster/types.d.ts' */
/** @import {OP_PARAMS} from '#cluster/tunnel/protocol.mjs' */
/** @import {z} from 'zod' */
/** @typedef {z.output<typeof OP_PARAMS['git.saved']>} Request */

const chunk = 1024 * 1024;
const limit = 2 ** 31;

/** Export only the exact retained job tip from its original clone. No
 * credentials, arbitrary paths or revisions travel over the tunnel.
 * @param {ModuleContext} ctx - Satellite
 * @param {Request} request - Job and destination recorded by the primary
 * @param {string} dir - Private temporary directory
 * @returns {Promise<string>} Pack path
 */
async function pack(
  ctx,
  { project, source, identity, commit, jobId, branch },
  dir
) {
  const cwd = ctx.paths.repo(project);
  const cloned = await pathExists(join(cwd, '.git'));
  const redirected = await pathExists(join(cwd, '.git', 'commondir'));
  if (!cloned || redirected) {
    throw conflict('the original project clone is unavailable');
  }
  const options = { cwd, env: gitEnvironmentFrom(ctx.env ?? process.env) };
  const original = await repositoryIdentity(
    { source, sourceKind: 'git', defaultBranch: null },
    options
  );
  if (!original || original !== identity) {
    throw conflict('Saved repository identity changed');
  }
  const refs = [recoveryName(jobId, commit), `refs/heads/${branch}`];
  let saved = false;
  for (const ref of refs) {
    const found = await gitTry(
      [...HARDENED_GIT, 'rev-parse', '--verify', '--end-of-options', ref],
      options
    );
    if (found?.trim() === commit) {
      saved = true;
      break;
    }
  }
  if (!saved) {
    throw conflict('The saved job ref no longer holds the recorded commit');
  }
  const hash = await git(
    [...HARDENED_GIT, 'pack-objects', '--quiet', '--revs', join(dir, 'saved')],
    { ...options, input: `${commit}\n`, timeoutMs: GIT_TIMEOUTS.push }
  );
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash.trim())) {
    throw conflict('Could not pack the saved commit');
  }
  return join(dir, `saved-${hash.trim()}.pack`);
}

/** Keep one immutable pack per transfer so a repeated offset is safe.
 * @param {ModuleContext} ctx - Satellite
 * @returns {(request:Request)=>Promise<{data:string}>} Chunk reader
 */
export function savedPacks(ctx) {
  /** @type {Map<string,Promise<{path:string,dispose:()=>Promise<void>}>>} */
  const active = new Map();
  /** @param {string} key - Transfer
   * @param {Request} request - Job
   * @returns {Promise<{path:string,dispose:()=>Promise<void>}>} Pack and cleanup
   */
  async function create(key, request) {
    /** @type {string} */
    let dir;
    try {
      dir = await mkdtemp(join(tmpdir(), 'vespiary-export-'));
    } catch (error) {
      active.delete(key);
      throw error;
    }
    const timer = setTimeout(async () => {
      try {
        await dispose();
      } catch {
        ctx.log.warn('Saved pack cleanup failed');
      }
    }, GIT_TIMEOUTS.push * 2);
    timer.unref();
    /** Remove a finished or interrupted transfer. */
    async function dispose() {
      clearTimeout(timer);
      active.delete(key);
      await rm(dir, { recursive: true, force: true });
    }
    try {
      const path = await pack(ctx, request, dir);
      return { path, dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  return async request => {
    const { offset, ...fields } = request;
    const key = JSON.stringify(fields);
    if (!active.has(key)) {
      if (offset === -1) {
        return { data: '' };
      }
      if (offset !== 0 || active.size >= 8) {
        throw conflict('Saved commit transfer unavailable. Retry the push.');
      }
      active.set(key, create(key, request));
    }
    const transfer = await active.get(key);
    if (!transfer) {
      throw conflict('Saved commit transfer expired');
    }
    if (offset === -1) {
      await transfer.dispose();
      return { data: '' };
    }
    await using file = await open(transfer.path);
    const buffer = Buffer.alloc(chunk);
    const { bytesRead } = await file.read(buffer, 0, chunk, offset);
    return { data: buffer.subarray(0, bytesRead).toString('base64') };
  };
}

/** Verify the complete pack in a disposable bare repository before asking
 * for a push credential. Never import satellite refs or config.
 * @param {ModuleContext} ctx - Primary
 * @param {TunnelHub} hub - Authenticated satellite connections
 * @param {{job:Job,project:Project}} input - Finished job and current destination
 * @param {string} cwd - Temporary repository
 * @returns {Promise<{cwd:string,env:Record<string,string>}>} Verified repository
 */
export async function receivePack(ctx, hub, { job, project }, cwd) {
  const { commit, repositoryIdentity: identity } = job.metadata;
  const node = job.leaseNode;
  const { source } = project;
  if (
    !node ||
    !job.branch ||
    project.sourceKind !== 'git' ||
    !safeSource(source) ||
    !identity
  ) {
    throw conflict(
      'Remote recovery needs the original Git repository identity'
    );
  }
  const options = { cwd, env: gitEnvironmentFrom(ctx.env ?? process.env) };
  const format = commit.length === 64 ? 'sha256' : 'sha1';
  await git(
    ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`],
    options
  );
  await git([...HARDENED_GIT, 'remote', 'add', 'origin', source], options);
  const current = await repositoryIdentity(project, options);
  if (current !== identity) {
    throw conflict('Saved repository identity changed');
  }
  const fields = {
    project: project.name,
    jobId: job.id,
    commit,
    source,
    identity,
    branch: job.branch,
  };
  // Supply the bundle header locally. Only the recorded tip is advertised,
  // and fetch checks all incoming objects without creating any refs.
  const path = join(cwd, 'saved.bundle');
  await download(ctx, hub, node, { fields, path });
  await git(
    [
      ...HARDENED_GIT,
      '-c',
      'fetch.fsckObjects=true',
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      path,
      'refs/heads/saved',
    ],
    { ...options, timeoutMs: GIT_TIMEOUTS.push }
  );
  const type = await git([...HARDENED_GIT, 'cat-file', '-t', commit], options);
  if (type.trim() !== 'commit') {
    throw conflict('The saved object is not a commit');
  }
  return options;
}

/** @param {ModuleContext} ctx - Primary
 * @param {TunnelHub} hub - Authenticated tunnel
 * @param {string} node - Source
 * @param {{fields:Omit<Request,'offset'>,path:string}} transfer - Checked identity and private destination
 */
async function download(ctx, hub, node, { fields, path }) {
  try {
    await using file = await open(path, 'wx');
    const format = fields.commit.length === 64 ? 'sha256' : 'sha1';
    await file.writeFile(
      `# v3 git bundle\n@object-format=${format}\n${fields.commit} refs/heads/saved\n\n`
    );
    let offset = 0;
    while (true) {
      const { data } = await hub.call(
        node,
        'git.saved',
        { ...fields, offset },
        { timeoutMs: GIT_TIMEOUTS.push }
      );
      const bytes = Buffer.from(data, 'base64');
      offset += bytes.length;
      if (offset > limit) {
        throw conflict('Saved commit pack exceeds 2 GiB');
      }
      await file.writeFile(bytes);
      if (bytes.length < chunk) {
        break;
      }
    }
  } finally {
    await hub
      .call(node, 'git.saved', { ...fields, offset: -1 })
      .catch(() =>
        ctx.log.warn({ jobId: fields.jobId }, 'Saved pack cleanup deferred')
      );
  }
}
