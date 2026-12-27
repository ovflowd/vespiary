import { mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT, OFFLINE_GIT } from './constants.mjs';
import {
  git,
  gitEnvironmentFrom,
  gitTry,
  recoveryName,
  recoveryRef,
} from './git.mjs';
import { repositoryIdentity } from './publish.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {OP_PARAMS} from '#cluster/tunnel/protocol.mjs' */
/** @import {z} from 'zod' */
/** @typedef {z.output<typeof OP_PARAMS['git.saved']>} Request */

const chunk = 1024 * 1024;

/** The clone that the request names, if it is still the one of the recorded
 * destination and still holds the saved commit.
 * @param {ModuleContext} ctx - Satellite
 * @param {Request} request - Job and destination recorded by the primary
 * @returns {Promise<{cwd:string,env:Record<string,string>}>} Offline options for it
 */
async function savedClone(
  ctx,
  { project, source, identity, commit, jobId, branch }
) {
  const cwd = ctx.paths.repo(project);
  const cloned = await pathExists(join(cwd, '.git'));
  const redirected = await pathExists(join(cwd, '.git', 'commondir'));
  if (!cloned || redirected) {
    throw conflict('the original project clone is unavailable');
  }
  const env = gitEnvironmentFrom(ctx.env ?? process.env);
  const options = { cwd, env: { ...env, ...OFFLINE_GIT } };
  const original = await repositoryIdentity(
    { source, sourceKind: 'git', defaultBranch: null },
    options
  );
  if (!original || original !== identity) {
    throw conflict('Saved repository identity changed');
  }
  for (const ref of [recoveryName(jobId, commit), `refs/heads/${branch}`]) {
    const found = await gitTry(
      [...HARDENED_GIT, 'rev-parse', '--verify', '--end-of-options', ref],
      options
    );
    if (found?.trim() === commit) {
      return options;
    }
  }
  throw conflict('The saved job ref no longer holds the recorded commit');
}

/** Export only the exact retained job tip from its original clone. No
 * credentials, arbitrary paths or revisions travel over the tunnel. What a
 * partial clone got from the Git host stays out: a blobless one lacks older
 * file versions, and this node may have no login to download them. What the
 * clone's remote branches hold stays out too, unless the primary asks for all.
 * @param {ModuleContext} ctx - Satellite
 * @param {Request} request - Job and destination recorded by the primary
 * @param {string} dir - Private temporary directory
 * @returns {Promise<string>} Pack path
 */
async function pack(ctx, request, dir) {
  const { commit, whole } = request;
  const options = await savedClone(ctx, request);
  const tips = ['for-each-ref', '--format=^%(objectname)', 'refs/remotes'];
  let held = '';
  if (!whole) {
    held = await git([...HARDENED_GIT, ...tips], options);
  }
  const borrower = { cwd: dir, env: options.env };
  await borrow(borrower, join(options.cwd, '.git'), commit);
  const hash = await git(
    [
      ...HARDENED_GIT,
      'pack-objects',
      '--quiet',
      '--revs',
      '--exclude-promisor-objects',
      join(dir, 'saved'),
    ],
    { ...borrower, input: `${commit}\n${held}`, timeoutMs: GIT_TIMEOUTS.push }
  );
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash.trim())) {
    throw conflict('Could not pack the saved commit');
  }
  return join(dir, `saved-${hash.trim()}.pack`);
}

/** Git moves a finished pack into place, which fails from one filesystem to
 * another, and a jailed Git sees a temporary folder only as a repository that
 * borrows the clone's objects. So the pack is written by one of those.
 * @param {{cwd:string,env:Record<string,string>}} options - Private folder
 * @param {string} common - Git folder of the original clone
 * @param {string} commit - Saved object
 */
async function borrow(options, common, commit) {
  const format = commit.length === 64 ? 'sha256' : 'sha1';
  await git(
    ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`],
    options
  );
  await writeFile(
    join(options.cwd, 'objects/info/alternates'),
    join(common, 'objects')
  );
  // History ends where the clone's does, if a job has made it shallow.
  const shallow = join(common, 'shallow');
  const cut = await pathExists(shallow);
  if (cut) {
    await symlink(shallow, join(options.cwd, 'shallow'));
  }
}

/** The commit is on the Git host now, so the ref that kept it goes.
 * @param {ModuleContext} ctx - Satellite
 * @param {Pick<Request,'project'|'commit'|'jobId'>} saved - What was published
 */
async function release(ctx, { project, commit, jobId }) {
  const env = gitEnvironmentFrom(ctx.env ?? process.env);
  const options = { cwd: ctx.paths.repo(project), env };
  await recoveryRef(options, jobId, commit, true);
}

/** @typedef {{path:string,keep:()=>void,dispose:()=>Promise<void>}} Transfer - A pack, what delays its expiry and what removes it */

/** @param {Transfer} transfer - A pack
 * @param {number} offset - Where to read
 * @returns {Promise<string>} Its next chunk, base64 */
async function readChunk(transfer, offset) {
  await using file = await open(transfer.path);
  const buffer = Buffer.alloc(chunk);
  const { bytesRead } = await file.read(buffer, 0, chunk, offset);
  // It expires when nobody asks for it, however long the transfer takes.
  transfer.keep();
  return buffer.subarray(0, bytesRead).toString('base64');
}

/** Pack the saved commit into a folder of its own, which expires.
 * @param {ModuleContext} ctx - Satellite
 * @param {Request} request - Job
 * @param {()=>void} forget - Takes the transfer off the list
 * @returns {Promise<Transfer>} Pack and cleanup
 */
async function createTransfer(ctx, request, forget) {
  /** @type {string} */
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-export-'));
  } catch (error) {
    forget();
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
    forget();
    await rm(dir, { recursive: true, force: true });
  }
  /** Put off the expiry. */
  const keep = () => {
    timer.refresh();
  };
  try {
    const path = await pack(ctx, request, dir);
    return { path, keep, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Keep one immutable pack per transfer so a repeated offset is safe.
 * @param {ModuleContext} ctx - Satellite
 * @returns {(request:Request)=>Promise<{data:string}>} Chunk reader
 */
export function savedPacks(ctx) {
  /** @type {Map<string,Promise<Transfer>>} */
  const active = new Map();
  return async request => {
    const { offset, ...fields } = request;
    if (offset === -2) {
      await release(ctx, fields);
      return { data: '' };
    }
    const key = JSON.stringify(fields);
    if (!active.has(key)) {
      if (offset === -1) {
        return { data: '' };
      }
      if (offset !== 0 || active.size >= 8) {
        throw conflict('Saved commit transfer unavailable. Retry the push.');
      }
      /** Take this transfer off the list. */
      const forget = () => {
        active.delete(key);
      };
      active.set(key, createTransfer(ctx, request, forget));
    }
    const transfer = await active.get(key);
    if (!transfer) {
      throw conflict('Saved commit transfer expired');
    }
    if (offset === -1) {
      await transfer.dispose();
      return { data: '' };
    }
    const data = await readChunk(transfer, offset);
    return { data };
  };
}
