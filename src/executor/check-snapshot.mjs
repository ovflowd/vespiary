import { relative, sep } from 'node:path';
import { Worker } from 'node:worker_threads';

import { resolveQueue, baseBranch } from '#config/sections/merge-queue.mjs';

import { resolveCommit, resolveLocalBranch } from './branches.mjs';
import {
  bindReaders,
  checkSelection,
  parseRules,
  plan,
  shadowSchema,
} from './check-selection.mjs';
import { TRACKING, OFFLINE_GIT } from './constants.mjs';
import { isCheckRun } from './integration-job.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import {Checks,Shadow} from './check-selection.mjs' */
/** @import {Workspace,WorkspaceContext,TrackedJob,ExecutorRuntime} from './types.d.ts' */
/** @typedef {(args:string[],input?:string)=>Promise<string>} Run */
/** @typedef {Map<string,{mode:string,id:string}>} Tree */
const regular = /^100(?:644|755)$/;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** @param {string} listing - NUL-separated ls-tree output
 * @returns {Tree} Paths with their modes and blob ids */
function tree(listing) {
  const entries = new Map();
  for (const line of listing.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, , id] = line.slice(0, tab).split(' ');
    if (tab < 0 || !sha.test(id) || line.includes('\uFFFD')) {
      throw new Error('Invalid tree');
    }
    entries.set(line.slice(tab + 1), { id, mode });
  }
  return entries;
}

/** @param {Run} run - Offline Git
 * @param {Tree} entries - Checked revision
 * @param {number} start - Read deadline starts here
 * @returns {Promise<Map<string,string>|undefined>} Verified immutable sources */
async function moduleSources(run, entries, start) {
  const files = [...entries].filter(
    ([p]) => p.endsWith('.mjs') || /(^|\/)package\.json$/.test(p)
  );
  if (files.some(([, f]) => !regular.test(f.mode))) {
    return;
  }
  const sources = new Map();
  let bytes = 0;
  for (let i = 0; i < files.length; i += 400) {
    if (Date.now() - start > 30000) {
      return;
    }
    const chunk = files.slice(i, i + 400);
    const output = await run(
      ['cat-file', '--batch'],
      chunk.map(([, f]) => `${f.id}\n`).join('')
    );
    const data = Buffer.from(output, 'latin1');
    bytes += data.length;
    if (bytes > 64 * 1024 * 1024) {
      return;
    }
    let offset = 0;
    for (const [p, f] of chunk) {
      const end = data.indexOf(10, offset);
      const [id, type, size] = data.toString('ascii', offset, end).split(' ');
      if (id !== f.id || type !== 'blob' || !/^\d+$/.test(size)) {
        return;
      }
      offset = end + 1 + Number(size);
      sources.set(p, data.toString('utf8', end + 1, offset));
      if (data[offset++] !== 10) {
        return;
      }
    }
  }
  return sources;
}

/** Read the module graph from immutable objects only. A worker limits CPU
 * time even if parsing a module never returns.
 * @param {Run} run - Offline Git
 * @param {Tree} entries - Checked revision
 * @param {string[]} paths - Changes
 * @returns {Promise<string[]>} Affected tests */
async function modules(run, entries, paths) {
  const start = Date.now();
  const sources = await moduleSources(run, entries, start);
  if (!sources) {
    return [];
  }
  for (const p of paths) {
    if (entries.has(p) && !sources.has(p)) {
      sources.set(p, '');
    }
  }
  const worker = new Worker(new URL('./check-worker.mjs', import.meta.url), {
    workerData: { paths, sources },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  return new Promise(resolve => {
    const timer = setTimeout(
      () => {
        void worker.terminate();
      },
      Math.max(1, 30000 - (Date.now() - start))
    );
    worker.once('message', resolve);
    worker.once('error', () => resolve([]));
    worker.once('exit', () => {
      clearTimeout(timer);
      resolve([]);
    });
  });
}

/** Read the rule blob exclusively by the target tree's object id.
 * @param {Run} run - Trusted Git context
 * @param {{target:string,base:string,directory?:string}} pins - Commits and check working directory
 * @param {Checks} checks - Project settings
 * @param {string} [head] - Saved commit, absent on a gate failure
 * @returns {Promise<Shadow>} What would have run */
export async function snapshot(run, pins, checks, head) {
  const { target, base } = pins;
  const listing = await run(['ls-tree', '-r', '-z', target]);
  const before = tree(listing);
  const blob = before.get('.vespiary/checks.yaml');
  if (!blob) {
    return { ...full('no target rules'), target, catalogKnown: true };
  }
  if (!regular.test(blob.mode)) {
    return full('unsafe target rules');
  }
  const yaml = await run(['cat-file', 'blob', blob.id]);
  const rules = parseRules(yaml);
  if (!rules.length) {
    return { ...full('no target rules'), target, catalogKnown: true };
  }
  if (!head || !sha.test(head)) {
    const result = await plan({
      ...pins,
      paths: [],
      special: true,
      files: [],
      landed: [...before.keys()],
      rules,
      checks,
    });
    return { ...result, reason: 'candidate snapshot unavailable' };
  }
  const raw = await run([
    'diff',
    '--raw',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    base,
    head,
    '--',
  ]);
  const changes = changedPaths(raw);
  const current = await run(['ls-tree', '-r', '-z', head]);
  const entries = tree(current);
  const files = [...entries]
    .filter(([, f]) => regular.test(f.mode))
    .map(([p]) => p);
  const result = await plan(
    {
      ...pins,
      ...changes,
      files,
      landed: [...before.keys()],
      rules,
      checks,
    },
    changed => modules(run, entries, changed)
  );
  return shadowSchema.parse(result);
}

/** @param {string} reason - What was unavailable
 * @returns {Shadow} No proposed omissions */
const full = reason => ({ reason, paths: [], rules: [], guards: [] });

/** @param {WorkspaceContext} context - Daemon Git runner
 * @param {Workspace} workspace - Fixed checkout
 * @param {TrackedJob['state']['job']} job - Leased job
 * @param {{checks:Checks,head?:string}} settings - Declarations and saved revision
 * @returns {Promise<Shadow>} Diagnostic only */
export async function readShadow(context, workspace, job, { checks, head }) {
  const { baseCommit } = workspace;
  const queued = isCheckRun(job);
  const base = queued ? job.metadata.shadowBase : baseCommit;
  if (!baseCommit || !sha.test(baseCommit) || !base || !sha.test(base)) {
    return full('unknown base');
  }
  const target = await targetTip(context, workspace, job);
  if (!target || !sha.test(target)) {
    return full('unknown target');
  }
  const at = worktreeOptions(context, workspace);
  const directory = relative(workspace.root, workspace.cwd)
    .split(sep)
    .join('/');
  return snapshot(
    (args, input) =>
      context.run(args, {
        ...at,
        env: { ...at.env, ...OFFLINE_GIT },
        input,
        encoding: input ? 'latin1' : 'utf8',
        timeoutMs: 10000,
      }),
    { target, base, directory: directory || undefined },
    checks,
    queued ? baseCommit : head
  );
}

/** Only the queue supplies the target pin of a separate candidate check.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Checkout
 * @param {TrackedJob['state']['job']} job - Leased job
 * @returns {Promise<string|null>} Last observed target */
async function targetTip(context, workspace, job) {
  if (isCheckRun(job)) {
    return job.metadata.shadowBase ?? null;
  }
  const { repoDir, remote } = workspace;
  if (!repoDir) {
    return null;
  }
  if (!remote) {
    const local = await resolveLocalBranch(context, repoDir, job.baseRef);
    return local && local.branch !== workspace.branch ? local.commit : null;
  }
  const branch = job.baseRef ?? job.project?.defaultBranch;
  if (
    branch === workspace.branch ||
    (branch && !baseBranch.safeParse(branch).success)
  ) {
    return null;
  }
  return resolveCommit(context, repoDir, TRACKING + (branch ?? 'HEAD'));
}

/** A broken rule or a missing blob must never change the job outcome.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Finished job
 * @param {unknown} [head] - Saved commit
 * @returns {Promise<Shadow|undefined>} Optional diagnostic */
export async function collectShadow(runtime, item, head) {
  const { job, workspace } = item.state;
  const overrides = job.project?.providerOverrides ?? {};
  const settings = checkSelection.safeParse(overrides.checkSelection).data;
  if (!settings) {
    return;
  }
  if (job.mode !== 'rw' && !isCheckRun(job)) {
    return full('no candidate checks');
  }
  try {
    if (
      workspace?.isGit &&
      workspace.created &&
      runtime.workspaces.shadow &&
      (!head || sha.test(String(head)))
    ) {
      const defaults = await runtime.ctx.services.settings.get('mergeQueue');
      const policy = resolveQueue(defaults, overrides);
      const result = await runtime.workspaces.shadow(workspace, job, {
        checks: bindReaders(settings.checks, policy.checkReaders),
        head: typeof head === 'string' ? head : undefined,
      });
      if (Buffer.byteLength(JSON.stringify(result)) < 200000) {
        return result;
      }
    }
  } catch {
    // No command or arbitrary repository text in diagnostics.
  }
  return full('snapshot unavailable');
}

/** @param {string} raw - Git diff --raw -z
 * @returns {{paths:string[],special:boolean}} Paths with unsafe modes flagged */
function changedPaths(raw) {
  const records = raw.split('\0');
  const paths = [];
  let special = false;
  for (let i = 0; i < records.length - 1; i += 2) {
    const [old, next] = records[i].slice(1).split(' ');
    special ||= [old, next].some(m => m !== '000000' && !regular.test(m));
    paths.push(records[i + 1]);
  }
  return { paths, special };
}
