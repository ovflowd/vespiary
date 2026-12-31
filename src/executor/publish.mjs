import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { conflict, isVespiaryError } from '#core/errors.mjs';
import { NOT_OWNER } from '#git/branches/ownership.mjs';
import { assertPublishedNames } from '#git/commit-names.mjs';
import { parseRemote, safeSource } from '#git/remote.mjs';
import { ownBranch } from '#services/job-branch.mjs';

import { GIT_TIMEOUTS, HARDENED_GIT } from './constants.mjs';
import { commitById, git, gitConfigEnv, gitEnv, gitTry } from './git.mjs';
import {
  publicationBranch,
  checkOwner,
  observeUpdate,
} from './publication-branch.mjs';
import {
  checkProtection,
  inspectBranch,
  SHARED_TIP,
  verifyCreation,
} from './push.mjs';

/** @import { PushProject, Transport } from '#git/types.d.ts' */
/** @import { GitConfigPair, GitOptions, PublicationInput,PublicationTarget,SavedCommit } from './types.d.ts' */

export const DIVERGED = 'push refused: non-fast-forward';

export const UNKNOWN_REPOSITORY =
  'Push refused: no recorded repository identity. An owner must confirm the destination via POST /api/v1/jobs/:id/recover-push.';

/**
 * Bind both project and effective destination before the agent starts.
 * A local-only path project need not have an origin.
 *
 * @param {PushProject} project - Current project
 * @param {GitOptions} options - Repository without transport rewrites
 * @returns {Promise<{identity:string,url:string}|null>} Verified destination
 */
const destination = async (project, options) => {
  const args = [...HARDENED_GIT, 'remote', 'get-url', '--all'];
  const fetch = await gitTry([...args, 'origin'], options);
  const push = await gitTry([...args, '--push', 'origin'], options);
  const url = fetch?.replace(/\n$/, '');
  if (
    !url ||
    fetch !== push ||
    !safeSource(url) ||
    (project.sourceKind === 'git' && url !== project.source)
  ) {
    return null;
  }
  // An explicit pushurl suppresses pushInsteadOf on origin. Check the
  // literal URL too, rejecting any matching push rewrite. A sentinel
  // distinguishes an empty rule set from a failed config read.
  const literal = await gitTry(
    [...HARDENED_GIT, 'ls-remote', '--get-url', '--', url],
    options
  );
  const rules = await gitTry(
    [
      ...HARDENED_GIT,
      '-c',
      'vespiary.probe=true',
      'config',
      '--null',
      '--get-regexp',
      '^(url\\..*\\.pushinsteadof|vespiary\\.probe)$',
    ],
    options
  );
  if (
    literal !== push ||
    !rules ||
    rules
      .split('\0')
      .some(
        rule =>
          rule.startsWith('url.') &&
          url.startsWith(rule.slice(rule.indexOf('\n') + 1))
      )
  ) {
    return null;
  }
  const identity = createHash('sha256')
    .update(JSON.stringify([project.sourceKind, project.source, url]))
    .digest('hex');
  return { identity, url };
};

/**
 * Keep only a fingerprint in executor state and public job metadata.
 *
 * @param {PushProject} project - Job project
 * @param {GitOptions} options - Prepared workspace
 * @returns {Promise<string|null>} Original repository fingerprint
 */
export const repositoryIdentity = async (project, options) => {
  const target = await destination(project, options);
  return target?.identity ?? null;
};

/**
 * @param {GitOptions} options - Original worktree
 * @returns {Promise<string>}
 * An absolute Git object directory in the selected repository.
 */
const objectPath = options =>
  git(
    [
      ...HARDENED_GIT,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ],
    options
  );

/**
 * @param {Pick<PublicationInput,'project'|'account'|'identity'|'options'>} input - Saved work
 * @returns {Promise<string>} The URL of its original repository, for the login's transport
 */
export const verifiedUrl = async ({ project, account, identity, options }) => {
  const current = await destination(project, options);
  if (!current || current.identity !== identity) {
    throw conflict(
      'push refused: original repository missing, changed or ambiguous'
    );
  }
  return account ? accountUrl(current.url, account) : current.url;
};

/** Without an account the node's own credential helpers log in.
 * @param {GitOptions & {cwd:string}} transport - Private bare repository
 * @param {Pick<PublicationInput,'account'|'options'>} input - Grant and daemon environment
 */
export const addDaemonLogin = async (transport, { account, options }) => {
  if (!account) {
    const credentials = await daemonCredentials(transport.cwd, options.env);
    Object.assign(transport.env, credentials);
  }
};

/**
 * Publish only owned job refs. The private hook checks the actual receive-pack
 * advertisement too, closing the race between ls-remote and a fast-forward.
 *
 * @param {PublicationInput} input - Saved object and authenticated transport
 * @returns {Promise<boolean>} Whether this push created the ref
 */
export const publish = async input => {
  const { project, account, options, env, observe } = input;
  const { commit } = input;
  const { branch, custom } = publicationBranch(input);
  const url = await verifiedUrl(input);
  const ref = `refs/heads/${branch}`;
  await git([...HARDENED_GIT, 'check-ref-format', ref], options);
  const objects = await objectPath(options);
  const cwd = await mkdtemp(join(tmpdir(), 'vespiary-publish-'));
  try {
    const transport = {
      cwd,
      env: isolatedEnv(env),
      timeoutMs: GIT_TIMEOUTS.push,
    };
    const format = commit.length === 64 ? 'sha256' : 'sha1';
    await git(
      ['init', '--bare', '--quiet', '--template=', `--object-format=${format}`],
      transport
    );
    await addDaemonLogin(transport, input);
    // From here on the repository borrows the clone's objects.
    await writeFile(join(cwd, 'objects/info/alternates'), objects);
    const created = await updateRemote(transport, {
      url,
      names: input.names,
      custom: custom
        ? { identity: String(input.identity), owner: input.owner }
        : undefined,
      createOnly: input.createOnly,
      start: input.start,
      commit,
      ref,
      landings: input.landings,
      observe,
      destination: { url, branch, protection: project.protection, account },
      branchRules: input.branchRules ?? [],
      context: input.context ?? { run: git },
    });
    return created;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

/** Repeat an interrupted transport while the satellite still holds its push grant.
 * @param {Parameters<typeof publish>[0]} input - Verified publication inputs
 * @param {boolean} enabled - Satellite recovery before reporting completion
 * @returns {Promise<boolean>}
 * The publication outcome from the last transport attempt.
 */
export async function publishFinalCommit(input, enabled) {
  for (const wait of enabled ? [1000, 2000, 0] : [0]) {
    try {
      return await publish(input);
    } catch (error) {
      if (
        !wait ||
        !isVespiaryError(error) ||
        !error.message.startsWith('git transport failed: network error')
      ) {
        throw error;
      }
      await delay(wait);
    }
  }
  throw conflict('Publication retries exhausted');
}

/** @typedef {{branch:string,landedTip?:string,leftBehindTip?:string}} Published - Published branch and evidence about the branch left behind */

/**
 * Leaves the branch of a series alone when its work landed. The fix goes to a
 * new branch of its own then, with the same checks. A branch that somebody
 * else moved holds commits the fix lacks, so the end of a job reports that and
 * only a later push leaves such a branch. If the protected tip still matches
 * the reviewed commit but ownership expired, only create a new ref.
 *
 * @param {Parameters<typeof publish>[0]} input - Verified publication inputs
 * @param {string} jobId - Job that made the commit
 * @param {{retry?:boolean,moved?:boolean}} [options] - Satellite recovery
 * before reporting completion, and whether to leave a branch that moved
 * @returns {Promise<Published>} Where the commit is
 */
export async function publishRound(input, jobId, { retry, moved } = {}) {
  const branch = String(input.branch);
  const fresh = ownBranch(jobId);
  try {
    await publishFinalCommit(input, retry === true);
    return { branch };
  } catch (error) {
    const first = input.id === jobId && !/-r[1-9]\d*$/.test(branch);
    const { message, details } =
      /** @type {Error & {details?:{tip?:string,unverifiedTip?:string}}} */ (
        error
      );
    const leftBehindTip = details?.unverifiedTip;
    const unverified = Boolean(leftBehindTip && leftBehindTip === input.start);
    // Only the job that created a custom branch may move it, so a fix of that
    // work goes to a branch of its own.
    const taken = [SHARED_TIP, NOT_OWNER].includes(message);
    const leaves = unverified || taken || (moved && message === DIVERGED);
    if (!leaves || first || branch === fresh) {
      throw error;
    }
    await publishFinalCommit(
      {
        ...input,
        branch: fresh,
        recordedBranch: fresh,
        createOnly: unverified ? 'absent' : 'recover',
      },
      retry === true
    );
    return unverified
      ? { branch: fresh, leftBehindTip }
      : { branch: fresh, landedTip: details?.tip };
  }
}

/**
 * Change only the transport of the fingerprinted repository. Keep the
 * original path spelling, including escapes and the optional .git suffix.
 *
 * @param {string} url - Verified origin
 * @param {Pick<Transport,'host'|'kind'>} account - Selected grant
 * @returns {string} Literal URL for both discovery and push
 */
const accountUrl = (url, { host, kind }) => {
  const remote = parseRemote(url);
  if (remote?.host !== host) {
    throw conflict('push refused: account host mismatch');
  }
  if (remote.transport === kind) {
    return url;
  }
  if (kind === 'https' && remote.transport === 'ssh') {
    const path = url.replace(
      /^(?:ssh:\/\/(?:[\w.-]+@)?[^/]+\/|(?:[\w.-]+@)?[\w.-]+:)/,
      ''
    );
    return `https://${host}/${path}`;
  }
  const prefix = `https://${host}/`;
  if (kind === 'ssh' && url.startsWith(prefix) && !host.includes(':')) {
    return `git@${host}:${url.slice(prefix.length)}`;
  }
  throw conflict('push refused: unsupported account transport');
};

/**
 * The fresh template-free bare repo has no local credentials. Read direct
 * system and global settings only. Even a global includeIf matching this
 * private repo can point to a helper in an agent-writable clone.
 *
 * @param {string} cwd - Private bare repository
 * @param {GitOptions['env']} env - Daemon environment without the grant
 * @returns {Promise<Record<string,string>>} Ordered credential settings
 */
const daemonCredentials = async (cwd, env) => {
  const config = await gitTry(['config', '--no-includes', '--null', '--list'], {
    cwd,
    env: gitEnv(env),
  });
  if (config === null) {
    throw conflict('push refused: cannot read daemon credentials');
  }
  /** @type {GitConfigPair[]} */
  const pairs = [];
  for (const entry of config.split('\0')) {
    if (entry.startsWith('credential.')) {
      const split = entry.indexOf('\n');
      pairs.push(
        split < 0
          ? [entry, 'true']
          : [entry.slice(0, split), entry.slice(split + 1)]
      );
    }
  }
  return gitConfigEnv(pairs);
};

/**
 * Keep only credential helpers from the prepared transport configuration.
 * The temporary repository cannot inherit repository or user URL rewrites.
 *
 * @param {GitOptions['env']} env - Authenticated environment
 * @returns {GitOptions['env']} Isolated environment
 */
export const isolatedEnv = env => {
  const clean = gitEnv(env);
  let count = 0;
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i += 1) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    if (key?.startsWith('credential.')) {
      clean[`GIT_CONFIG_KEY_${count}`] = key;
      clean[`GIT_CONFIG_VALUE_${count}`] = env[`GIT_CONFIG_VALUE_${i}`] ?? '';
      count += 1;
    }
  }
  return {
    ...clean,
    GIT_CONFIG_COUNT: String(count),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
};

/**
 * Guard against a different advertisement during receive-pack.
 * @param {string} cwd - Temporary repository
 * @param {string} expected - Old object or zero for creation
 */
const guardPush = async (cwd, expected) => {
  await writeFile(
    join(cwd, 'pre-push'),
    `#!/bin/sh
read -r local oid remote old || exit 1
test "$old" = "${expected}" || exit 1
if read -r extra; then exit 1; fi
`,
    { mode: 0o700 }
  );
};

/**
 * Verify the live default and ancestor immediately before a normal push.
 *
 * @param {GitOptions & {cwd:string}} transport - Private bare repository
 * @param {PublicationTarget} target - Verified destination
 * @returns {Promise<boolean>} Whether this push created the ref
 */
const updateRemote = async (transport, target) => {
  const { url, commit, ref, context } = target;
  const args = [...HARDENED_GIT, '-c', 'http.followRedirects=false'];
  const inspected = await inspectBranch(target, transport, args);
  if (typeof inspected === 'string') {
    throw conflict(`push refused: ${inspected}`);
  }
  const old = inspected.expected;
  const record = await checkOwner(target, old);
  if (!target.custom && old === commit) {
    return false;
  }
  if (old) {
    await checkAncestor(transport, args, old, target);
  }
  await guardPush(transport.cwd, old || '0'.repeat(commit.length));
  await checkProtection({
    ...target.destination,
    exists: Boolean(old),
    expected: old,
    observe: target.observe,
  });
  if (old === commit) {
    return false;
  }
  await assertPublishedNames(transport, target, inspected.refs);
  const since = Date.now();
  const push = context.run(
    [
      ...args,
      '-c',
      `core.hooksPath=${transport.cwd}`,
      'push',
      '--porcelain',
      '--no-follow-tags',
      '--recurse-submodules=no',
      '--',
      url,
      `${commitById(commit)}:${ref}`,
    ],
    transport
  );
  if (old) {
    const status = await push;
    await record?.(status);
    await observeUpdate(target, status, old);
    return false;
  }
  const status = await push.catch(async error => {
    await verifyCreation(inspected, commit, false);
    throw error;
  });
  await verifyCreation(inspected, commit, true);
  await record?.(status);
  await target.observe?.(target.destination.branch, commit, since);
  return true;
};

/** @param {GitOptions} transport - Private repository
 * @param {string[]} args - Hardened Git options
 * @param {string} old - Advertised object
 * @param {SavedCommit} target - Saved object and recovery policy
 */
const checkAncestor = async (transport, args, old, target) => {
  const { commit, createOnly, start } = target;
  if (old.length !== commit.length || !/^[a-f0-9]+$/.test(old)) {
    throw conflict('push refused: invalid remote object');
  }
  if (createOnly === 'absent') {
    throw conflict('push refused: recovery branch already exists');
  }
  if (createOnly === 'recover') {
    // Only an earlier attempt of the same job can have left one of these.
    const made = await gitTry(
      [...args, 'rev-list', '--first-parent', commit, `^${start}`],
      transport
    );
    if (!made?.split('\n').includes(old)) {
      throw conflict('push refused: recovery branch already exists');
    }
    return;
  }
  const ancestor = await gitTry(
    [...args, 'merge-base', '--is-ancestor', old, commit],
    transport
  );
  if (ancestor === null) {
    throw conflict(DIVERGED);
  }
};
