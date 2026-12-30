import { once } from 'node:events';
import { relative, sep } from 'node:path';
import { Worker } from 'node:worker_threads';

import { resolveQueue } from '#config/sections/merge-queue.mjs';
import { MINUTE_MS } from '#core/constants.mjs';

import { resolveCommit, resolveLocalBranch } from './branches.mjs';
import {
  bindChecks,
  checkSelection,
  parseRules,
  plan,
  shadowSchema,
} from './check-selection.mjs';
import { TRACKING, OFFLINE_GIT } from './constants.mjs';
import { PermanentJobError } from './errors.mjs';
import { isCheckRun, isProofRun } from './integration-job.mjs';
import { planProof } from './rule-proof.mjs';
import { worktreeOptions } from './workspace-context.mjs';

/** @import {Checks,Shadow} from './check-selection.mjs' */
/** @import {Wanted} from './rule-proof.mjs' */
/** @import {ExecJob,LaunchSpec,Workspace,WorkspaceContext,TrackedJob,ExecutorRuntime} from './types.d.ts' */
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
 * @param {(path:string)=>boolean} [wanted] - Which files, the modules unless given
 * @returns {Promise<Map<string,string>|undefined>} Verified immutable sources */
async function readSources(run, entries, start, wanted = isModule) {
  const files = [...entries].filter(([p]) => wanted(p));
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

/** @param {string} path - Repository path
 * @returns {boolean} Whether the module graph needs its text */
const isModule = path =>
  path.endsWith('.mjs') || /(^|\/)package\.json$/.test(path);

/** Read the module graph from immutable objects only.
 * @param {Run} run - Offline Git
 * @param {Tree} entries - Checked revision
 * @param {string[]} paths - Changes
 * @returns {Promise<string[]>} Affected tests */
async function modules(run, entries, paths) {
  const start = Date.now();
  const sources = await readSources(run, entries, start);
  if (!sources) {
    return [];
  }
  for (const p of paths) {
    if (entries.has(p) && !sources.has(p)) {
      sources.set(p, '');
    }
  }
  await using graph = graphWorker(sources);
  const tests = await graph.ask(paths, 30000 - (Date.now() - start));
  return tests;
}

/** A worker limits CPU time even if parsing a module never returns. It builds
 * the graph once and answers one question at a time.
 * @param {Map<string,string>} sources - Verified immutable sources
 * @returns {AsyncDisposable & {ask:(paths:string[],timeoutMs:number)=>Promise<string[]>}} Affected tests, none in doubt. It throws without an answer in time or memory */
function graphWorker(sources) {
  const worker = new Worker(new URL('./check-worker.mjs', import.meta.url), {
    workerData: sources,
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  // A failed worker exits, which answers every question.
  worker.on('error', () => {});
  /** @type {Promise<[]>} */
  const ended = new Promise(resolve => {
    worker.once('exit', () => resolve([]));
  });
  return {
    /** @param {string[]} paths - Changed files
     * @param {number} timeoutMs - Ends the worker after it
     * @returns {Promise<string[]>} Affected tests */
    ask: async (paths, timeoutMs) => {
      const timer = setTimeout(
        () => void worker.terminate(),
        Math.max(1, timeoutMs)
      );
      try {
        worker.postMessage(paths, []);
        const [tests] = await Promise.race([once(worker, 'message'), ended]);
        if (!tests) {
          throw new Error('The import graph gave no answer');
        }
        return tests;
      } finally {
        clearTimeout(timer);
      }
    },
    /** @returns {Promise<void>} Ends the worker, also while it works */
    [Symbol.asyncDispose]: async () => {
      await worker.terminate();
    },
  };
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
  const files = regularFiles(entries);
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

/** @param {Tree} entries - Checked revision
 * @returns {string[]} Paths without links and submodules */
const regularFiles = entries =>
  [...entries].filter(([, f]) => regular.test(f.mode)).map(([p]) => p);

/** What a proof of one rule has to try. A probe changes no import, so the
 * graph of the commit holds for all of them.
 * @param {Run} run - Trusted Git context
 * @param {{commit:string,directory?:string}} pins - Target tip and check working directory
 * @param {Checks} checks - Project settings
 * @param {Wanted} wanted - Rule, number of probes and what earlier jobs did
 * @returns {ReturnType<typeof planProof>} Nothing without that rule */
export async function proofPlan(run, pins, checks, wanted) {
  const listing = await run(['ls-tree', '-r', '-z', pins.commit]);
  const entries = tree(listing);
  const blob = entries.get('.vespiary/checks.yaml');
  if (!blob || !regular.test(blob.mode)) {
    return;
  }
  const yaml = await run(['cat-file', 'blob', blob.id]);
  const target = {
    ...pins,
    files: regularFiles(entries),
    rules: parseRules(yaml),
    checks,
  };
  const sources = await readSources(run, entries, Date.now());
  await using graph = graphWorker(sources ?? new Map());
  const found = await planProof(target, wanted, {
    /** @param {string[]} changed - One file
     * @returns {Promise<string[]>} Its tests */
    adapter: changed => graph.ask(changed, 30000),
    /** @param {string[]} files - Files of the rule
     * @returns {Promise<Map<string,string>>} Their text */
    read: async files => {
      const kind = new Set(files);
      const texts = await readSources(run, entries, Date.now(), path =>
        kind.has(path)
      );
      if (!texts) {
        throw new Error('Cannot read the files of the check rule');
      }
      return texts;
    },
  });
  return found;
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
  const { run, directory } = pinned(context, workspace);
  return snapshot(
    run,
    { target, base, directory },
    checks,
    queued ? baseCommit : head
  );
}

/** @param {WorkspaceContext} context - Daemon Git runner
 * @param {Workspace} workspace - Fixed checkout
 * @returns {{run:Run,directory:string|undefined}} Offline Git, and where the checks run */
function pinned(context, workspace) {
  const at = worktreeOptions(context, workspace);
  const directory = relative(workspace.root, workspace.cwd)
    .split(sep)
    .join('/');
  return {
    directory: directory || undefined,
    /** @type {Run} */
    run: (args, input) =>
      context.run(args, {
        ...at,
        env: { ...at.env, ...OFFLINE_GIT },
        input,
        encoding: input ? 'latin1' : 'utf8',
        timeoutMs: 10000,
      }),
  };
}

/** @param {WorkspaceContext} context - Daemon Git runner
 * @param {Workspace} workspace - Fixed checkout
 * @param {Checks} checks - Declarations
 * @param {Wanted} wanted - Rule, number of probes and what earlier jobs did
 * @returns {ReturnType<typeof planProof>} Nothing without that rule */
export async function readProof(context, workspace, checks, wanted) {
  const { baseCommit: commit } = workspace;
  if (!commit || !sha.test(commit)) {
    return;
  }
  const { run, directory } = pinned(context, workspace);
  return proofPlan(run, { commit, directory }, checks, wanted);
}

/** The time limit of the job is the one of the proof. It ends a little
 * earlier, so that the job can still say so.
 * @param {ExecutorRuntime} runtime - Worker
 * @param {TrackedJob} item - Job being prepared
 * @param {Workspace} workspace - Its checkout
 * @returns {Promise<LaunchSpec['proof']>} Nothing for other jobs */
export async function launchProof(runtime, item, workspace) {
  const { job, timeoutMin } = item.state;
  if (!isProofRun(job)) {
    return;
  }
  const { ruleProof } = job.metadata;
  const checks = await declaredChecks(runtime, job.project);
  let found;
  if (checks) {
    found = await runtime.workspaces.proof?.(workspace, checks, ruleProof);
  }
  if (!found) {
    throw new PermanentJobError(
      'The target branch or the settings no longer have this check rule'
    );
  }
  return { ...found, timeoutMs: Math.ceil(timeoutMin * MINUTE_MS * 0.9) };
}

/** @param {ExecutorRuntime} runtime - Worker
 * @param {ExecJob['project']} project - Project of the job
 * @returns {Promise<Checks|undefined>} Its named checks, if it has any */
async function declaredChecks(runtime, project) {
  const overrides = project?.providerOverrides;
  const settings = checkSelection.safeParse(overrides?.checkSelection).data;
  if (!project || !overrides || !settings) {
    return;
  }
  const defaults = await runtime.ctx.services.settings.get('mergeQueue');
  const { checkReaders } = resolveQueue(defaults, overrides);
  return bindChecks(settings.checks, checkReaders, project);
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
  const branch =
    workspace.checkedOutBase ?? job.baseRef ?? job.project?.defaultBranch;
  if (branch === workspace.branch) {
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
  const checks = await declaredChecks(runtime, job.project);
  if (!checks || isProofRun(job)) {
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
      const result = await runtime.workspaces.shadow(workspace, job, {
        checks,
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
