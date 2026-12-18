import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { readTextFile, writeFileAtomic } from '#core/fs.mjs';
import { assertJobBranch, isProtectedBranch } from '#services/job-branch.mjs';

import { DEFAULT_GIT_EMAIL, GIT_TIMEOUTS } from './constants.mjs';
import { stateDir } from './state.mjs';

/**
 * @import {
 *   FinalizeInput,
 *   FinalizeResult,
 *   GitOptions,
 *   WorkspaceContext,
 * } from './types.d.ts'
 */

/**
 * `-c key=value` arguments for each config pair.
 *
 * @param {[string, string][]} pairs - Config keys and values
 * @returns {string[]} git arguments
 */
const configArgs = pairs =>
  pairs.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

const reserved =
  /^[^\S\n]*(?:approved-by|signed-off-by|vespiary-[\w-]*|assisted-by)[^\S\n]*[:=]/im;
const unsafe = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;

/** @param {string} value - Message or trailer */
const clean = value => !unsafe.test(value.replaceAll(/[\n\t]/g, ''));

/** @param {string} value - Agent input or title */
const safeText = value => clean(value) && !reserved.test(value);

/**
 * @param {string|null} raw - File contents
 * @param {string} title - Fallback subject
 */
const messageText = (raw, title) => {
  const subject = raw?.split('\n', 1)[0].trim() ?? '';
  const fallback =
    safeText(title) && title.trim() ? title.trim() : 'Job changes';
  return raw && subject && [...subject].length <= 100 && safeText(raw)
    ? raw.trim()
    : fallback;
};

/**
 * Reads bounded agent input without following links and appends trusted trailers.
 * @param {Pick<FinalizeInput,'messagePath'|'model'|'trailers'> & {job:Pick<FinalizeInput['job'],'title'|'id'|'provider'>}} input - Commit context
 * @returns {Promise<string>} The message
 */
export const commitMessage = async input => {
  const { job, messagePath } = input;
  let raw = null;
  if (messagePath) {
    raw = await readTextFile(messagePath, { maxBytes: 65537 }).catch(
      () => null
    );
  }
  const lines = [messageText(raw, job.title), '', `Vespiary-Job: ${job.id}`];
  const trailers = z
    .record(z.string().regex(/^[\w-]+$/), z.string().max(512))
    .safeParse(input.trailers);
  for (const [key, value] of Object.entries(trailers.data ?? {})) {
    if (/^(?:approved-by$|signed-off-by$|vespiary-)/i.test(key)) {
      throw new Error('Reserved commit trailer');
    }
    const expanded = value
      .replaceAll('{provider}', () => job.provider)
      .replaceAll('{model}', () => input.model ?? 'default');
    if (expanded.includes('\n')) {
      throw new Error('Invalid multiline trailer');
    }
    lines.push(`${key}: ${expanded}`);
  }
  const message = lines.join('\n');
  if (
    !clean(message) ||
    job.id.includes('\n') ||
    Buffer.byteLength(message) > 65536
  ) {
    throw new Error('Invalid or oversized commit message');
  }
  return message;
};

/**
 * Commits whatever the agent left uncommitted, as the configured user and
 * signed when signing is on.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace, job, git user and signing
 * config
 * @param {GitOptions} options - git options for the worktree
 * @returns {Promise<boolean>} Whether there was anything to commit
 */
const commitLeftovers = async (context, input, options) => {
  const status = await context.run(['status', '--porcelain'], options);
  if (!status.trim()) {
    return false;
  }

  await context.run(['add', '-A'], options);
  const message = await commitMessage(input);
  const identity = configArgs([
    ['user.name', input.gitUser.name],
    ['user.email', input.gitUser.email ?? DEFAULT_GIT_EMAIL],
  ]);
  const dir = await mkdtemp(join(tmpdir(), 'vespiary-message-'));
  try {
    const file = join(dir, 'message');
    await writeFile(file, message, { mode: 0o600, flag: 'wx' });
    await context.run(
      [
        ...identity,
        ...configArgs(input.signing ?? []),
        'commit',
        '--quiet',
        '--cleanup=verbatim',
        '-F',
        file,
      ],
      {
        ...options,
        env: { ...options.env, ...input.commitEnv },
        timeoutMs: GIT_TIMEOUTS.commit,
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return true;
};

const protocol = ['-c', 'protocol.version=2'];

/**
 * @param {string} refs - Git's symbolic and resolved refs
 * @param {string} destination - Full destination ref
 * @param {string[]} rules - Protected branches including the live default
 */
const inspectTips = (refs, destination, rules) => {
  const protectedTips = new Set();
  let expected = '';
  for (const line of refs.split('\n')) {
    const [value, name] = line.split('\t');
    if (
      name === 'HEAD' ||
      (name?.startsWith('refs/heads/') &&
        isProtectedBranch(name.slice('refs/heads/'.length), rules))
    ) {
      protectedTips.add(value);
    }
    if (name !== destination) {
      continue;
    }
    if (value.startsWith('ref: ')) {
      return 'push skipped: symbolic remote branch';
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) || expected) {
      return 'push skipped: ambiguous remote branch';
    }
    expected = value;
  }
  return { expected, protectedTip: protectedTips.has(expected) };
};

/**
 * @param {WorkspaceContext} context - Git runners and job paths
 * @param {FinalizeInput} input - Job and policy
 * @param {GitOptions} pushOptions - Authenticated git options
 * @param {string} branch - Job branch
 */
const inspectBranch = async (context, input, pushOptions, branch) => {
  const remote = await context.probe(
    ['remote', 'get-url', '--push', '--all', 'origin'],
    pushOptions
  );
  if (!remote?.trim() || remote.trim().includes('\n')) {
    return 'push skipped: expected one origin push URL';
  }
  const destination = `refs/heads/${branch}`;
  // Even v0 can advertise symbolic HEAD. Git requires v2 and the server-option
  // capability for this empty option, so a silent downgrade fails closed.
  const refs = await context.probe(
    [
      ...protocol,
      'ls-remote',
      '--symref',
      '--server-option=',
      '--',
      remote.trim(),
      'HEAD',
      'refs/heads/*',
    ],
    pushOptions
  );
  const head = refs && /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs);
  if (!refs || !head) {
    return 'push skipped: cannot verify symbolic refs and remote default. Enable Git protocol v2 with server-option and server-side branch protection';
  }
  const rules = [...(input.branchRules ?? []), head[1]];
  assertJobBranch(branch, rules);
  const tips = inspectTips(refs, destination, rules);
  if (typeof tips === 'string') {
    return tips;
  }
  const { expected, protectedTip } = tips;
  // The agent can forge a receipt in the job directory. Keep it with daemon state.
  const receipt = join(
    stateDir(context.paths),
    `${input.job.id}.created-branch`
  );
  const hash = createHash('sha256').update(remote.trim()).digest('hex');
  const key = `${hash} ${destination}`;
  const previous = await readTextFile(receipt, { maxBytes: 4096 }).catch(
    () => null
  );
  const owned = previous === `${key} ${expected}`;
  if (expected && protectedTip && !owned) {
    return 'push skipped: destination shares a protected branch commit and may be symbolic';
  }
  return { destination, expected, receipt, key, owned };
};

/**
 * Pushes the job's branch to origin.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace and the environment pushes run
 * with
 * @param {GitOptions} options - git options for the worktree
 * @param {string} commit - Exact job commit to push
 * @returns {Promise<string | null>} Why the push was skipped, or null once it
 * went through
 */
const pushBranch = async (context, input, options, commit) => {
  const branch = input.workspace.branch ?? '';
  assertJobBranch(branch, input.branchRules);
  const pushOptions = {
    cwd: options.cwd,
    env: context.worktreeEnv(input.workspace, input.pushEnv),
    timeoutMs: GIT_TIMEOUTS.push,
  };
  const inspected = await inspectBranch(context, input, pushOptions, branch);
  if (typeof inspected === 'string') {
    return inspected;
  }
  const { destination, expected, receipt, key, owned } = inspected;
  // An explicit lease alone would allow overwriting divergent history.
  if (expected) {
    await context.run(
      ['merge-base', '--is-ancestor', expected, commit],
      options
    );
  }
  await context.run(
    [
      ...protocol,
      'push',
      '--quiet',
      '--no-follow-tags',
      `--force-with-lease=${destination}:${expected}`,
      'origin',
      `${commit}:${destination}`,
    ],
    pushOptions
  );

  if (!expected || owned) {
    await writeFileAtomic(receipt, `${key} ${commit}`).catch(() => {
      context.log.warn(
        { jobId: input.job.id },
        'Could not record remote branch creation'
      );
    });
  }
  return null;
};

/**
 * Commits what the agent left uncommitted and pushes the branch when asked. A
 * git failure is reported in the result, not thrown: the job's own result still
 * gets recorded.
 *
 * @param {WorkspaceContext} context - The workspace context
 * @param {FinalizeInput} input - The workspace, job, git user, signing config
 * and push settings
 * @returns {Promise<FinalizeResult>} The head commit, commits ahead of the
 * base, and what was done
 */
export const finalizeWorkspace = async (context, input) => {
  const { workspace } = input;
  /** @type {FinalizeResult} */
  const result = {
    commit: null,
    commits: 0,
    committed: false,
    pushed: false,
    error: null,
  };
  if (!workspace.isGit || !workspace.branch) {
    return result;
  }

  const options = { cwd: workspace.root, env: context.worktreeEnv(workspace) };
  try {
    if (input.branchRules) {
      assertJobBranch(workspace.branch, input.branchRules);
    }
    result.committed = await commitLeftovers(context, input, options);
    const head = await context.run(['rev-parse', 'HEAD'], options);
    result.commit = head.trim();

    if (workspace.baseCommit) {
      const ahead = await context.run(
        ['rev-list', '--count', `${workspace.baseCommit}..HEAD`],
        options
      );
      result.commits = Number(ahead.trim()) || 0;
    }

    if (input.push && result.commits > 0) {
      result.error = await pushBranch(context, input, options, result.commit);
      result.pushed = result.error === null;
    }
  } catch (error) {
    result.error = /** @type {Error} */ (error).message;
  }

  return result;
};
