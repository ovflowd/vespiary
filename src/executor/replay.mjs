import { z } from 'zod';

import { landPolicy } from '#config/sections/merge-queue.mjs';
import { conflict } from '#core/errors.mjs';

import { renumber, resolveHunks, rewrite } from './conflict-hunks.mjs';
import { DEFAULT_GIT_EMAIL, GIT_TIMEOUTS } from './constants.mjs';
import { assertReverts, compare } from './replay-compare.mjs';

/** @import {FinalizeInput,GitOptions,WorkspaceContext} from './types.d.ts' */
/** @import {Run,ReplayReport} from './conflict-hunks.mjs' */
const sha = z.string().regex(/^[0-9a-f]{40}$/);
/** @typedef {{run:Run,root:string,report:ReplayReport,generated:Set<string>,answers:string[]}} Session */

/** Three-way merge of a conflicted file's mode.
 * @param {string} stages - Unmerged index entries of one path
 * @returns {string} The mode to record */
function mergedMode(stages) {
  const [base, main, incoming] = [1, 2, 3].map(
    stage => new RegExp(`^(\\d+) \\w+ ${stage}\\t`, 'm').exec(stages)?.[1]
  );
  const regular = new Set(['100644', '100755']);
  if (
    !main ||
    !incoming ||
    !regular.has(main) ||
    !regular.has(incoming) ||
    (main !== incoming && main !== base && incoming !== base)
  ) {
    throw conflict('Unsupported deletion or mode conflict');
  }
  return main === base ? incoming : main;
}

/** @param {Session} session - Failed three-way application */
async function conflicts({ run, root, report, generated, answers }) {
  const list = await run(['diff', '--name-only', '--diff-filter=U', '-z']);
  if (!list) {
    throw conflict('Replay failed without text conflicts');
  }
  for (const path of list.split('\0').filter(Boolean)) {
    const stages = await run(['ls-files', '-u', '--', path]);
    const mode = mergedMode(stages);
    report.files.push(path);
    if (generated.has(path)) {
      report.generate = true;
      await run(['restore', '--ours', '--', path]);
    } else {
      await run(['restore', '--merge', '--conflict=zdiff3', '--', path]);
      await rewrite(root, path, text =>
        resolveHunks(text, path, report.hunks, answers)
      );
    }
    await run(['add', '--', path]);
    // Restoring keeps the target's mode, and the index alone would leave the
    // checkout dirty for the next commit of the range.
    const flag = mode === '100755' ? '+x' : '-x';
    await run(['update-index', `--chmod=${flag}`, '--', path]);
    await run(['restore', '--worktree', '--', path]);
  }
  if (JSON.stringify(report).length > 60000 || report.hunks.length > 64) {
    throw conflict('Conflict exceeds repair budget');
  }
}

/** @param {Session} session - Executor checkout
 * @param {{base:string,head:string,fork:string,method:string}} range - Original boundary and current destination */
async function applyRange(session, { base, head, fork, method }) {
  const { run, answers, report, root } = session;
  const linear = method === 'rebase';
  const commits = await replayCommits(run, linear, head, fork);
  for (const commit of commits) {
    try {
      await run(['cherry-pick', '--no-commit', commit]);
    } catch {
      await conflicts(session);
      if (report.hunks.some(h => h.resolution === undefined)) {
        await run(['reset', '--hard', base]);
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
        await commitMerge(run, { base, head, tree });
      } else {
        await run(['commit', '--allow-empty', '-C', linear ? commit : head]);
        if (linear) {
          report.applied = [...(report.applied ?? []), commit];
        }
      }
    }
  }
  if (answers.length) {
    throw conflict('Mismatched repair answers');
  }
}

/** `git merge` refuses a head the target already contains, even if the target
 * reverted it. Amending keeps both parents and applies the signing config.
 * @param {Run} run - Protected Git
 * @param {{base:string,head:string,tree:string}} merge - Parents and content */
async function commitMerge(run, { base, head, tree }) {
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
  await run(['reset', '--hard', merge.trim()]);
  await run(['commit', '--amend', '--allow-empty', '-C', head]);
}

/** @param {Session} session - Provisional checkout
 * @param {string} start - Provisional SHA */
async function generatedOutputs({ run, generated, report }, start) {
  await run(['reset', '--mixed', start]);
  const changed = await run(['diff', '--name-only', '-z']);
  const paths = changed.split('\0').filter(p => generated.has(p));
  if (!paths.length) {
    throw conflict('No generated output');
  }
  await run(['add', '--', ...paths]);
  await run(['commit', '--amend', '--no-edit']);
  delete report.generate;
}

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Signed job
 * @param {GitOptions} options - Checkout */
export async function replay(context, input, options) {
  const { metadata: m } = input.job;
  const start = sha.parse(input.workspace.baseCommit),
    base = sha.parse(m.generateFrom ?? start),
    head = sha.parse(m.mergeHead),
    fork = sha.parse(m.reviewedBase);
  const policy = landPolicy.parse({
    mergeMethod: m.mergeMethod,
    regenerate: m.regenerate,
  });
  const run = runner(context, input, options);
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
  const generated = new Set(rules.flatMap(rule => rule.paths));
  const answers = z
    .array(z.string().max(16000))
    .max(64)
    .default([])
    .parse(m.answers);
  const session = {
    run,
    generated,
    answers,
    report,
    root: input.workspace.root,
  };
  if (m.generateFrom) {
    await generatedOutputs(session, start);
  } else {
    await run(['reset', '--hard', base]);
    await applyRange(session, { base, head, fork, method: policy.mergeMethod });
    if (report.hunks.some(h => h.resolution === undefined)) {
      return report;
    }
  }
  return compare(run, report, { base, head, fork });
}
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
  await run(['merge-base', '--is-ancestor', fork, head]);
  if (m.mergeMethod === 'rebase') {
    const commits = await replayCommits(run, true, head, fork);
    for (const commit of commits) {
      await run(['cherry-pick', '--no-commit', commit]);
      const staged = await run(['diff', '--cached', '--raw']);
      if (staged) {
        await run(['commit', '-C', commit]);
      }
    }
  } else {
    const tree = await run([
      'merge-tree',
      '--write-tree',
      `--merge-base=${fork}`,
      base,
      head,
    ]);
    await assertReverts(run, { base, head, fork, result: tree.trim() });
    const current = await run(['rev-parse', `${base}^{tree}`]);
    if (tree.trim() !== current.trim()) {
      await commitMerge(run, { base, head, tree });
    }
  }
  const end = await run(['rev-parse', 'HEAD']);
  return end.trim() !== base;
}

/** Merge from the original boundary even if the target reverted a prefix.
 * @param {WorkspaceContext} context - Worktree Git access
 * @param {FinalizeInput} input - Commit identity and job
 * @param {GitOptions} options - Worktree options
 * @param {(ctx:WorkspaceContext,input:FinalizeInput,options:GitOptions)=>Promise<boolean>} commitLeftovers - Signed commit */
export async function squash(context, input, options, commitLeftovers) {
  const head = sha.parse(input.job.metadata.mergeHead);
  const base = sha.parse(input.job.metadata.reviewedBase);
  await context.run(['merge-base', '--is-ancestor', base, head], options);
  const merged = await context.run(
    ['merge-tree', '--write-tree', `--merge-base=${base}`, 'HEAD', head],
    options
  );
  const tree = sha.parse(merged.trim());
  const start = await context.run(['rev-parse', 'HEAD'], options);
  await assertReverts(args => context.run(args, options), {
    base: start.trim(),
    head,
    fork: base,
    result: tree,
  });
  await context.run(['read-tree', '-m', '-u', 'HEAD', tree], options);
  const committed = await commitLeftovers(context, input, options);
  const actual = await context.run(['rev-parse', 'HEAD^{tree}'], options);
  if (actual.trim() !== tree) {
    throw new Error('Integration differs from reviewed merge');
  }
  return committed;
}

/** @param {WorkspaceContext} context - Git runner
 * @param {FinalizeInput} input - Signer
 * @param {GitOptions} options - Checkout */
function runner(context, input, options) {
  const config = [
    ['user.name', input.gitUser.name],
    ['user.email', input.gitUser.email ?? DEFAULT_GIT_EMAIL],
    ['rerere.enabled', 'true'],
    ['rerere.autoupdate', 'false'],
    ...(input.signing ?? []),
  ];
  /** @type {Run} */
  const run = args =>
    context.run(
      [
        '--literal-pathspecs',
        ...config.flatMap(([k, v]) => ['-c', `${k}=${v}`]),
        ...args,
      ],
      {
        ...options,
        env: { ...options.env, ...input.commitEnv },
        timeoutMs: GIT_TIMEOUTS.commit,
      }
    );
  return run;
}

/** @param {Run} run - Protected Git
 * @param {boolean} linear - Keep individual commits
 * @param {string} head - Approved head
 * @param {string} fork - Original base */
async function replayCommits(run, linear, head, fork) {
  const history = await run([
    'rev-list',
    '--reverse',
    '--parents',
    `${fork}..${head}`,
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
  // A single synthetic parent preserves even a reviewed prefix reverted on main.
  let aggregate = '';
  if (!linear) {
    aggregate = await run([
      'commit-tree',
      `${head}^{tree}`,
      '-p',
      fork,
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
}
