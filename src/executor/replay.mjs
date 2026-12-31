import { z } from 'zod';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';

import {
  mergedMode,
  renumber,
  resolveHunks,
  rewrite,
} from './conflict-hunks.mjs';
import { GIT_TIMEOUTS } from './constants.mjs';
import { copyCommit } from './copy-commit.mjs';
import { PermanentJobError } from './errors.mjs';
import {
  assertCommit,
  assertReviewed,
  mergeReviewed,
} from './landing-rule.mjs';
import { listDocuments } from './markdown-list-edits.mjs';
import { protectIgnored } from './merge-work.mjs';
import { resetter } from './own-branch.mjs';
import { compare } from './replay-compare.mjs';
import { committerSettings, SAME_CANDIDATE } from './same-commit.mjs';
import { sharedVersion } from './shared-version.mjs';

/** @import {FinalizeInput,GitOptions,WorkspaceContext} from './types.d.ts' */
/** @import {Run,ReplayReport} from './conflict-hunks.mjs' */
const sha = z.string().regex(/^[0-9a-f]{40}$/);
/** @typedef {{run:Run,root:string,report:ReplayReport,generated:Set<string>,answers:string[],listsOnly:boolean,subjects?:Record<string,string>,reset:ReturnType<typeof resetter>}} Session */

/** @param {Session} session - Failed three-way application */
const conflicts = async session => {
  const { run, root, report, generated, answers } = session;
  const list = await run(['diff', '--name-only', '--diff-filter=U', '-z']);
  if (!list) {
    throw conflict('Replay failed without text conflicts');
  }
  for (const path of list.split('\0').filter(Boolean)) {
    const stages = await run(['ls-files', '-u', '--', path]);
    const mode = mergedMode(stages);
    const entries = stages.trimEnd().split('\n');
    session.listsOnly &&=
      /\.md$/i.test(path) &&
      entries.length === 3 &&
      entries.every(entry => entry.startsWith('100644 '));
    report.files.push(path);
    if (generated.has(path)) {
      report.generate = true;
      await run(['restore', '--ours', '--', path]);
    } else {
      /** @type {string[]|undefined} */
      let originals;
      if (session.listsOnly) {
        originals = await listDocuments(run, path, entries);
      }
      await run(['restore', '--merge', '--conflict=zdiff3', '--', path]);
      await rewrite(root, path, text =>
        resolveHunks(text, path, report.hunks, { answers, originals })
      );
    }
    await run(['update-index', '--', path]);
    // Restoring keeps the target's mode, and the index alone would leave the
    // checkout dirty for the next commit of the range.
    const flag = mode === '100755' ? '+x' : '-x';
    await run(['update-index', `--chmod=${flag}`, '--', path]);
    await run(['restore', '--worktree', '--', path]);
  }
  if (JSON.stringify(report).length > 60000 || report.hunks.length > 64) {
    throw conflict('Conflict exceeds repair budget');
  }
};

/** @param {Session} session - Executor checkout
 * @param {{base:string,head:string,shared:string,method:string}} range - Last version both sides know and current destination */
const applyRange = async (session, { base, head, shared, method }) => {
  const { run, answers, report, root } = session;
  const linear = method === 'rebase';
  const commits = await replayCommits(run, linear, head, shared);
  for (const commit of commits) {
    try {
      await run(['cherry-pick', '--no-commit', commit]);
    } catch (error) {
      if (error instanceof PermanentJobError) {
        throw error;
      }
      await conflicts(session);
      if (report.hunks.some(h => h.resolution === undefined)) {
        await session.reset(base);
        return;
      }
    }
    if (commit === commits.at(-1)) {
      await renumber(run, root, base, report);
    }
    const staged = await run(['diff', '--cached', '--raw']);
    if (staged || report.generate) {
      if (method === 'keep') {
        const tree = await run(['write-tree']);
        await commitMerge(session, { base, head, tree });
      } else {
        await copyCommit(run, linear ? commit : head, session.subjects, true);
        if (linear) {
          report.applied = [...(report.applied ?? []), commit];
        }
      }
    }
  }
  if (answers.length) {
    throw conflict('Mismatched repair answers');
  }
};

/** `git merge` refuses a head the target already contains, even if the target
 * reverted it. Amending keeps both parents and applies the signing config.
 * @param {Pick<Session,'run'|'reset'>} git - Protected Git
 * @param {{base:string,head:string,tree:string}} merge - Parents and content */
const commitMerge = async ({ run, reset }, { base, head, tree }) => {
  const merge = await run([
    'commit-tree',
    tree.trim(),
    '-p',
    base,
    '-p',
    head,
    '-m',
    'Reviewed range',
  ]);
  await reset(merge.trim());
  await run(['commit', '--amend', '--allow-empty', '-C', head]);
};

/** @param {Session} session - Provisional checkout
 * @param {string} start - Provisional SHA */
const generatedOutputs = async ({ run, reset, generated, report }, start) => {
  await reset(start, 'mixed');
  const changed = await run(['diff', '--name-only', '-z']);
  const paths = changed.split('\0').filter(p => generated.has(p));
  if (!paths.length) {
    throw conflict('No generated output');
  }
  await run(['update-index', '--remove', '--', ...paths]);
  // In a checkout an agent can write, Git does not refuse an empty commit.
  const parents = await run(['rev-parse', 'HEAD^@']);
  const left = await run(['diff', '--cached', '--raw', 'HEAD^']);
  if (!left && parents.trim().split('\n').length === 1) {
    throw conflict('The generated output undoes the approved change');
  }
  await run(['commit', '--amend', '--no-edit']);
  report.files = [...new Set([...report.files, ...paths])];
  delete report.generate;
};

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Signed job
 * @param {GitOptions} options - Checkout
 * @returns {Promise<ReplayReport>}
 * The candidate outcome and evidence for the queue's landing decision.
 */
export async function replay(context, input, options) {
  const { metadata: m } = input.job;
  const start = sha.parse(input.workspace.baseCommit);
  const base = sha.parse(m.generateFrom ?? start);
  const head = sha.parse(m.mergeHead);
  const fork = sha.parse(m.reviewedBase);
  const policy = landPolicy.parse({
    mergeMethod: m.mergeMethod,
    regenerate: m.regenerate,
  });
  const run = runner(context, input, options);
  const reset = resetter(run, input.workspace, context.isolated);
  const current = await run(['rev-parse', 'HEAD']);
  if (current.trim() !== start) {
    throw conflict('Checkout moved during replay');
  }
  await run(['merge-base', '--is-ancestor', fork, head]);
  const messages = await run(['log', '--no-walk', '--format=%B', head, base]);
  const stats = await run(['diff', '--stat', fork, head]);
  /** @type {ReplayReport} */
  const report = m.generateFrom
    ? structuredClone(m.prior)
    : {
        intent: messages.slice(0, 4000) + stats.slice(0, 2000),
        hunks: [],
        files: [],
      };
  const rules = policy.regenerate.filter(
    rule => !m.generateFrom || rule.paths.some(p => report.files.includes(p))
  );
  const answers = z
    .array(z.string().max(16000))
    .max(64)
    .default([])
    .parse(m.answers);
  const session = {
    subjects: m.subjects,
    reset,
    listsOnly: !m.generateFrom && !answers.length,
    run,
    generated: new Set(rules.flatMap(rule => rule.paths)),
    answers,
    report,
    root: input.workspace.root,
  };
  if (m.generateFrom) {
    await generatedOutputs(session, start);
  } else {
    const shared = await sharedVersion(run, { base, head, fork });
    await protect(context, input, options, [base, head, `${shared}..${head}`]);
    await reset(base);
    const range = { base, head, shared, method: policy.mergeMethod };
    await applyRange(session, range);
    await describeTarget(run, report, { base, fork });
    if (report.hunks.some(h => h.resolution === undefined)) {
      return report;
    }
  }
  return compare(run, report, { base, head, fork, reset }, session.listsOnly);
}
/** Whoever repairs a conflict also needs to know why the target changed.
 * @param {Run} run - Protected Git
 * @param {ReplayReport} report - Conflicted files so far
 * @param {{base:string,fork:string}} range - Target tip and review start */
const describeTarget = async (run, report, { base, fork }) => {
  if (!report.files.length) {
    return;
  }
  const log = await run([
    'log',
    '--no-merges',
    '--max-count=20',
    '--format=%h %s%n%b',
    `${fork}..${base}`,
    '--',
    ...report.files,
  ]);
  report.targetLog = log.slice(0, 4000);
};

/** Apply only the approved range when conflict repair is off. Git's inferred
 * range would include every unlanded commit below it.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options
 * @returns {Promise<boolean>} Whether anything was committed */
export async function applyApproved(context, input, options) {
  const { metadata: m } = input.job;
  const head = sha.parse(m.mergeHead);
  const fork = sha.parse(m.reviewedBase);
  const run = runner(context, input, options);
  const start = await run(['rev-parse', 'HEAD']);
  const base = start.trim();
  const range = { base, head, fork };
  await run(['merge-base', '--is-ancestor', fork, head]);
  if (m.mergeMethod === 'rebase') {
    const shared = await sharedVersion(run, range);
    await protect(context, input, options, [`${shared}..${head}`]);
    const commits = await replayCommits(run, true, head, shared);
    for (const commit of commits) {
      await run(['cherry-pick', '--no-commit', commit]);
      const staged = await run(['diff', '--cached', '--raw']);
      if (staged) {
        await copyCommit(run, commit, m.subjects);
      }
      await assertCommit(run, commit, 'HEAD', staged ? 'HEAD^' : 'HEAD');
    }
    await assertReviewed(run, { ...range, result: 'HEAD' });
  } else {
    const tree = await mergeReviewed(run, range);
    const current = await run(['rev-parse', `${base}^{tree}`]);
    if (tree !== current.trim()) {
      await protect(context, input, options, [tree]);
      const reset = resetter(run, input.workspace, context.isolated);
      await commitMerge({ run, reset }, { base, head, tree });
    }
  }
  const end = await run(['rev-parse', 'HEAD']);
  return end.trim() !== base;
}

/** Merge from the last version both sides know.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options
 * @param {(ctx:WorkspaceContext,input:FinalizeInput,options:GitOptions,author:string[])=>Promise<boolean>} commitLeftovers - Signed commit
 * @returns {Promise<boolean>}
 * The signed commit outcome used for a squash landing.
 */
export async function squash(context, input, options, commitLeftovers) {
  const head = sha.parse(input.job.metadata.mergeHead);
  const fork = sha.parse(input.job.metadata.reviewedBase);
  /** @type {Run} */
  const run = (args, stdin) => context.run(args, { ...options, input: stdin });
  await run(['merge-base', '--is-ancestor', fork, head]);
  const start = await run(['rev-parse', 'HEAD']);
  const range = { base: start.trim(), head, fork };
  const tree = await mergeReviewed(run, range);
  await protect(context, input, options, [tree]);
  await context.run(['read-tree', '-m', '-u', 'HEAD', tree], options);
  const identity = await run([
    'log',
    '-1',
    '--no-show-signature',
    '--format=%an <%ae>%x00%ai',
    head,
  ]);
  const [author, date] = identity.trimEnd().split('\0');
  const committed = await commitLeftovers(context, input, options, [
    `--author=${author}`,
    `--date=${date}`,
  ]);
  const actual = await context.run(['rev-parse', 'HEAD^{tree}'], options);
  if (actual.trim() !== tree) {
    throw new Error('Integration differs from reviewed merge');
  }
  return committed;
}

/** Refuse to overwrite ignored files with incoming ones.
 * @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Checkout to protect
 * @param {GitOptions} options - Checkout
 * @param {string[]} incoming - Trees and ranges */
const protect = async (context, input, options, incoming) => {
  for (const tree of incoming) {
    await protectIgnored(context, options, tree, input.workspace.gitDir);
  }
};

/** Fold a gate repair into the change it repairs. The target then gets one
 * commit with the approved message, author and job trailer, and the failing
 * candidate below the repair never enters its history.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options */
export async function repairCommit(context, input, options) {
  const { metadata: m } = input.job;
  const base = sha.parse(m.repairFrom);
  const head = sha.parse(m.mergeHead);
  const start = sha.parse(input.workspace.baseCommit);
  const run = runner(context, input, options);
  await run(['merge-base', '--is-ancestor', base, start]);
  await run(['merge-base', '--is-ancestor', start, 'HEAD']);
  const trees = await run([
    'rev-parse',
    ...[start, 'HEAD', base].map(commit => `${commit}^{tree}`),
  ]);
  const [before, after, target] = trees.trim().split('\n');
  if (before === after) {
    throw conflict('The repair changed nothing');
  }
  if (after === target) {
    throw conflict('The repair undoes the approved change');
  }
  await resetter(run, input.workspace, context.isolated)(base, 'soft');
  await copyCommit(run, head, m.subjects);
}

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Signer
 * @param {GitOptions} options - Checkout
 * @returns {Run} A Git runner bound to this checkout and environment.
 */
const runner = (context, input, options) => {
  const config = [
    ...committerSettings(input.gitUser),
    ...SAME_CANDIDATE,
    // Every conflict is rebuilt from the index, and Git turns this on by itself
    // as soon as a repository has recorded resolutions.
    ['rerere.enabled', 'false'],
    ...(input.signing ?? []),
  ];
  /** @type {Run} */
  const run = (args, stdin) =>
    context.run(
      [
        '--literal-pathspecs',
        ...config.flatMap(([k, v]) => ['-c', `${k}=${v}`]),
        ...args,
      ],
      {
        ...options,
        input: stdin,
        env: { ...options.env, ...input.commitEnv },
        timeoutMs: GIT_TIMEOUTS.commit,
      }
    );
  return run;
};

/** @param {Run} run - Protected Git
 * @param {boolean} linear - Keep individual commits
 * @param {string} head - Approved head
 * @param {string} shared - Last version both sides know
 * @returns {Promise<string[]>}
 * Ordered source commits for a linear replay, or one aggregate commit.
 */
const replayCommits = async (run, linear, head, shared) => {
  const history = await run([
    'rev-list',
    '--reverse',
    '--parents',
    `${shared}..${head}`,
  ]);
  if (
    linear &&
    history
      .trim()
      .split('\n')
      .some(row => row.split(' ').length > 2)
  ) {
    throw conflict('Rebase requires linear history');
  }
  // A single synthetic parent makes Git merge from the shared version.
  let aggregate = '';
  if (!linear) {
    aggregate = await run([
      'commit-tree',
      `${head}^{tree}`,
      '-p',
      shared,
      '-m',
      'Reviewed range',
    ]);
  }
  return linear
    ? history
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(row => row.split(' ')[0])
    : [aggregate.trim()];
};
