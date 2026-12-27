/** The primary's side of recovering a commit that only a satellite has: it
 * receives the pack into a private repository and checks it there. */
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '#core/errors.mjs';
import { safeSource } from '#git/remote.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT } from './constants.mjs';
import { sortingText } from './git-said.mjs';
import { git, gitEnvironmentFrom } from './git.mjs';
import {
  addDaemonLogin,
  isolatedEnv,
  repositoryIdentity,
  verifiedUrl,
} from './publish.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {TunnelHub} from '#cluster/types.d.ts' */
/** @import {OP_PARAMS} from '#cluster/tunnel/protocol.mjs' */
/** @import {z} from 'zod' */
/** @import {PublicationInput} from './types.d.ts' */
/** @typedef {z.output<typeof OP_PARAMS['git.saved']>} Request */

const chunk = 1024 * 1024;
const limit = 2 ** 31;
const bundle = 'saved.bundle';

/** Prepare a disposable bare repository and receive the satellite's pack in
 * it. Never import satellite refs or config.
 * @param {ModuleContext} ctx - Primary
 * @param {TunnelHub} hub - Authenticated satellite connections
 * @param {{job:Job,project:Project}} input - Finished job and current destination
 * @param {string} cwd - Temporary repository
 * @returns {Promise<Source>} Repository for `importPack`, and the node's side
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
  /** Receive the saved commit.
   * @param {boolean} whole - With what the node's remote branches hold */
  const receive = async whole => {
    const transfer = { fields: { ...fields, whole }, path: join(cwd, bundle) };
    await download(ctx, hub, node, transfer);
  };
  /** Ask for the history that was left out.
   * @returns {Promise<void>} Once it is here */
  const all = () => receive(true);
  /** Tell the node that its recovery ref has served. */
  const release = async () => {
    try {
      const request = { ...fields, whole: false, offset: -2 };
      await hub.call(node, 'git.saved', request);
    } catch {
      ctx.log.warn({ jobId: job.id }, 'The saved commit ref stays on its node');
    }
  };
  await receive(false);
  return { options, all, release };
}

/**
 * @typedef {object} Source
 * @property {{cwd:string,env:Record<string,string>}} options - Temporary repository
 * @property {()=>Promise<void>} all - Receives the saved commit with its whole history
 * @property {()=>Promise<void>} release - Lets the node drop its recovery ref
 */

/** @typedef {Pick<PublicationInput,'project'|'account'|'identity'|'env'|'commit'|'options'>} Received - Bare repository, login and saved commit */

/** Downloads the whole history of the verified repository's branches and tags
 * into the private bare repository, with the login that will push.
 * @param {Received} input - Verified destination and transport
 */
async function fetchHistory(input) {
  const url = await verifiedUrl(input);
  const transport = {
    cwd: String(input.options.cwd),
    env: isolatedEnv(input.env),
    timeoutMs: GIT_TIMEOUTS.clone,
  };
  await addDaemonLogin(transport, input);
  await git(
    [
      ...HARDENED_GIT,
      '-c',
      'http.followRedirects=false',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--',
      url,
      '+refs/heads/*:refs/heads/*',
      '+refs/tags/*:refs/tags/*',
    ],
    transport
  );
}

/** Takes the pack's commit into the repository. Git checks that every object
 * of it is present before it accepts the pack. What it checks of their content
 * in a fetch from a bundle differs between versions, and `checkObjects` does
 * that, so it is off here.
 * @param {Received['options']} options - Repository with the fetched history
 */
async function unpack(options) {
  await git(
    [
      ...HARDENED_GIT,
      '-c',
      'fetch.fsckObjects=false',
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      join(String(options.cwd), bundle),
      'refs/heads/saved',
    ],
    { ...options, timeoutMs: GIT_TIMEOUTS.push }
  );
}

/** @param {unknown} error - Why Git did not take the pack
 * @returns {Error} What a person reads about it */
const incomplete = error =>
  conflict(
    'The saved commit is incomplete: it is damaged, or builds on history that the Git host no longer has and the node cannot send',
    undefined,
    error
  );

/** Checks the objects that a push of the commit would send, as strictly as Git
 * checks a transfer. What the host has stays out of it: old history can fail
 * these checks and still be fine where it is.
 * @param {Received['options']} options - Repository with history and commit
 * @param {string} commit - Saved commit
 */
async function checkObjects(options, commit) {
  const local = { ...options, timeoutMs: GIT_TIMEOUTS.push };
  const host = await git(
    [...HARDENED_GIT, 'for-each-ref', '--format=^%(objectname)'],
    local
  );
  const name = await git(
    [
      ...HARDENED_GIT,
      // The other way can take in objects that the host has.
      '-c',
      'pack.useSparse=false',
      'pack-objects',
      '--quiet',
      '--revs',
      'sent',
    ],
    { ...local, input: `${commit}\n${host}` }
  );
  // Here, not in an empty repository: it reads what the new objects point to.
  try {
    await git(
      [
        ...HARDENED_GIT,
        'index-pack',
        '--strict',
        '-o',
        'sent-checked.idx',
        `sent-${name.trim()}.pack`,
      ],
      local
    );
  } catch (error) {
    if (!/fsck error/.test(sortingText(error))) {
      throw error;
    }
    throw conflict(
      'The saved commit has an object that Git refuses, such as a file named .git',
      undefined,
      error
    );
  }
}

/** The pack can leave out what the satellite got from the Git host, so take
 * that history from there. The host may have dropped some of it since, which
 * the satellite then sends after all.
 * @param {Received} input - Received repository, login and saved commit
 * @param {Source} source - The satellite's side
 */
export async function importPack(input, source) {
  const { options, commit } = input;
  await fetchHistory(input);
  try {
    await unpack(options);
  } catch {
    await source.all();
    await unpack(options).catch(again => {
      throw incomplete(again);
    });
  }
  const type = await git([...HARDENED_GIT, 'cat-file', '-t', commit], options);
  if (type.trim() !== 'commit') {
    throw conflict('The saved object is not a commit');
  }
  await checkObjects(options, commit);
}

/** @param {ModuleContext} ctx - Primary
 * @param {TunnelHub} hub - Authenticated tunnel
 * @param {string} node - Source
 * @param {{fields:Omit<Request,'offset'>,path:string}} transfer - Checked identity and private destination
 */
async function download(ctx, hub, node, { fields, path }) {
  // A node that answers slowly, or without end, keeps nothing waiting.
  const until = Date.now() + GIT_TIMEOUTS.clone;
  try {
    await using file = await open(path, 'w');
    const format = fields.commit.length === 64 ? 'sha256' : 'sha1';
    await file.writeFile(
      `# v3 git bundle\n@object-format=${format}\n${fields.commit} refs/heads/saved\n\n`
    );
    let offset = 0;
    while (true) {
      const left = until - Date.now();
      if (left <= 0) {
        throw conflict('The saved commit transfer took too long');
      }
      const { data } = await hub.call(
        node,
        'git.saved',
        { ...fields, offset },
        { timeoutMs: Math.min(GIT_TIMEOUTS.push, left) }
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
