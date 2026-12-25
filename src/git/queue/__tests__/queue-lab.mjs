import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { commandFailure, runCommand } from '#core/process.mjs';
import { finalizeWorkspace } from '#executor/finalize.mjs';
import { git, gitTry } from '#executor/git.mjs';
import { addOwner } from '#test/services.mjs';

import { completeReport } from '../equivalence.mjs';
import { control, lanes, readLane } from '../merge.mjs';
import { digest } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { group } from '../summary.mjs';
import { repository } from './merge-repo.mjs';

/** @import {FinalizeResult} from '#executor/types.d.ts' */
/** @import {Job,JobFailure} from '#services/types.d.ts' */
/** @typedef {JobFailure|undefined} MaybeEnd */

const actor = { by: 'test' };

/** Git as the developer of the fixture runs it, where a test gave a daemon a
 * sandbox: that one is for the daemon's own Git, which the checkout of the
 * fixture is not.
 * @param {string[]} args - Git arguments
 * @param {{cwd:string,env:Record<string,string>}} options - Where, with what */
async function outside(args, options) {
  const result = await runCommand('git', args, options);
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${commandFailure(result)}`);
  }
  return result.stdout;
}

/** Real repositories, queue and executor integration. Only model replies and
 * check results are scripted.
 * @param {import('#test/types.d.ts').TestServices} t - Scratch home
 * @param {object} policy - Queue settings */
export async function lab(t, policy) {
  const { source, run } = await repository(t.paths.home);
  const { projects, queue, jobs } = t.services;
  /** Scripted parts. Checks see the tested commit, a repair edits the failing
   * checkout, a node can sign, and a push can fail. No result means that the worker crashed. `end` fails a job
   * before it does anything.
   * `nodes` take the queued workers in turn, and `signing` can depend on the worker.
   * `build` makes a candidate in the place of this fixture's own checkout, and `sandboxed` says that its Git runs in a sandbox.
   * `required` answers for the host's required checks, which pass unless a test
   * says otherwise.
   * @type {{authorize?:()=>Promise<void>,required?:(sha:string,named?:boolean)=>Promise<boolean>,sandboxed?:boolean,build?:(job:Job & {leaseToken:string},signing?:string[][])=>Promise<{result:FinalizeResult,from:string}>,check:(ref:string,job:Job)=>Promise<string|string[]|undefined>,crash?:string,end?:(job:Job)=>MaybeEnd|Promise<MaybeEnd>,nodes?:string[],satellites?:string[],repair?:(job:Job)=>Promise<void>,signing?:string[][]|((job:Job & {leaseToken:string})=>string[][]|undefined),problem?:string,publish?:(job:Job)=>string|undefined,verdict:(job:Job)=>Promise<string|undefined>}} */
  const hooks = {
    check: async () => 'ok',
    verdict: async () => 'APPROVED',
  };
  const ctx = /** @type {import('#src/types.d.ts').ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      async verifyLeader() {
        await hooks.authorize?.();
        return true;
      },
      log: { ...console, warn() {} },
      requiredChecks:
        async () =>
        async (
          /** @type {string} */ sha,
          /** @type {boolean|undefined} */ named
        ) =>
          hooks.required?.(sha, named) ?? true,
    })
  );
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      review: { enabled: false },
      land: {
        enabled: true,
        requireSignature: false,
        approvalMode: 'standing',
        preparationConcurrency: 1,
        ...policy,
      },
    },
  });
  await addOwner(t, 'operator');
  const standing = /** @type {{approvalMode?:string}} */ (policy);
  if (standing.approvalMode !== 'per-entry') {
    const grant = /** @type {const} */ ({ action: 'grant', id: p.id });
    await control(ctx, grant, 'person:operator', true);
  }
  const root = join(t.paths.home, 'checkout');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: t.paths.home,
    TMPDIR: t.paths.home,
    GIT_AUTHOR_NAME: 'Author',
    GIT_AUTHOR_EMAIL: 'author@example.org',
    GIT_COMMITTER_NAME: 'Author',
    GIT_COMMITTER_EMAIL: 'author@example.org',
  };
  await run('clone', '-q', source, root);
  /** @param {string[]} args - Checkout command */
  const work = async (...args) => {
    const out = await (hooks.sandboxed ? outside : git)(args, {
      cwd: root,
      env,
    });
    return out.trim();
  };
  /** @param {string} name - Subject
   * @param {Record<string,string>} files - New content
   * @returns {Promise<string>} Commit on the current branch */
  async function commit(name, files) {
    for (const [path, text] of Object.entries(files)) {
      await writeFile(join(root, path), text);
    }
    await work('add', '-A');
    await work('commit', '-q', '--allow-empty', '-m', name);
    return work('rev-parse', 'HEAD');
  }
  /** @param {string} resultSummary - Reply
   * @param {{mergeBranch?:string,[key:string]:unknown}} metadata - Git evidence */
  async function finish(resultSummary, metadata) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await queue.markRunning(job.id, job.leaseToken, {
      branch: metadata.mergeBranch,
    });
    await queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  }
  /** Publish the checkout as finished work.
   * @param {string} baseCommit - Where its reviewer starts
   * @param {string} [parentId] - Continued work */
  async function submit(baseCommit, parentId) {
    const head = await work('rev-parse', 'HEAD');
    const job = await queue.enqueue(
      { project: p.id, title: 'work', prompt: 'edit', parentId },
      actor
    );
    const branch = `vespiary/${job.id}`;
    await work('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    await finish('Done', {
      commit: head,
      baseCommit,
      pushed: true,
      mergeBranch: branch,
    });
    return { id: job.id, head };
  }
  /** @param {{id:string,head:string}} item - Submitted work
   * @param {string} [verdict] - Review outcome */
  async function review({ id, head }, verdict = 'APPROVED') {
    await queue.enqueue(
      {
        project: p.id,
        title: 'review',
        prompt: 'review',
        kind: 'review',
        parentId: id,
        mode: 'ro',
      },
      actor
    );
    await finish(verdict, { baseCommit: head });
    if (verdict === 'APPROVED') {
      await control(ctx, { action: 'add', id }, 'owner', true);
    }
  }
  /** @param {string} name - Target branch commit to publish */
  const publish = name => work('push', '-qf', 'origin', `${name}:main`);
  /** The candidate as this fixture's own checkout builds it.
   * @param {Job & {leaseToken:string}} job - Integration
   * @param {string[][]} [signing] - Settings that sign its commits */
  async function build(job, signing) {
    const baseCommit = String(job.baseRef);
    const branch = `vespiary/${job.id}`;
    await work('fetch', '-q', 'origin');
    await work('switch', '-qfC', branch, baseCommit);
    if (job.metadata.repairFrom) {
      await hooks.repair?.(job);
    }
    const result = await finalizeWorkspace(
      /** @type {any} */ ({ run: git, probe: gitTry, worktreeEnv: () => env }),
      /** @type {any} */ ({
        workspace: { root, isGit: true, branch, baseCommit },
        job,
        gitUser: { name: 'Queue', email: 'queue@example.org' },
        signing,
      })
    );
    return { result, from: root };
  }
  /** @param {Job & {leaseToken:string}} job - Integration */
  async function integrate(job) {
    const { signing } = hooks;
    const baseCommit = String(job.baseRef);
    const branch = `vespiary/${job.id}`;
    const settings = typeof signing === 'function' ? signing(job) : signing;
    const { result, from } = await (hooks.build ?? build)(job, settings);
    const { error: failure, ...evidence } = result;
    if (!result.commit) {
      return { failure: failure ?? 'No commit', committed: false };
    }
    const error = failure ?? hooks.publish?.(job) ?? null;
    if (result.committed && !error) {
      if (from !== root) {
        await work('fetch', '-q', from, result.commit);
      }
      await work(
        'push',
        '-q',
        'origin',
        `${result.commit}:refs/heads/${branch}`
      );
    }
    return {
      ...evidence,
      baseCommit: job.metadata.repairFrom ?? baseCommit,
      mergeBranch: branch,
      gitError: error,
      pushed: result.committed && !error,
    };
  }
  /** @param {Job & {leaseToken:string}} job - Leased worker
   * @param {(job:Job)=>Promise<string|undefined>} [reply] - Model answers */
  async function perform(job, reply) {
    const ended = await hooks.end?.(job);
    if (ended) {
      await queue.fail(job.id, job.leaseToken, ended);
      return;
    }
    /** @type {object} */
    let metadata = { baseCommit: job.baseRef };
    let text = await reply?.(job);
    /** @type {string|undefined} */
    let error;
    if (job.metadata.mergeHead) {
      const { failure, ...evidence } = await integrate(job);
      if (failure) {
        await queue.fail(job.id, job.leaseToken, {
          error: failure,
          retryable: false,
        });
        return;
      }
      metadata = evidence;
      text = evidence.committed ? 'INTEGRATED' : completeReport;
    } else if (job.kind === 'review') {
      text = await hooks.verdict(job);
      error = text ? undefined : 'lease expired: node stopped heartbeating';
    } else if (!text) {
      const result = await hooks.check(String(job.baseRef), job);
      metadata = {
        ...metadata,
        mergeReport: result && [result].flat(),
        checkProblems: [hooks.problem ?? ''],
      };
      error = result ? undefined : (hooks.crash ?? 'Setup failed');
    }
    if (error) {
      // The executor reports setup errors and lost workers like this.
      await queue.fail(job.id, job.leaseToken, { error, retryable: true });
      return;
    }
    await queue.complete(job.id, job.leaseToken, {
      resultSummary: text,
      metadata: { mergeSource: digest(source), ...metadata },
    });
  }
  /** @type {(Job & {leaseToken:string})[]} */
  let held = [];
  /** Finish every queued worker like an executor would.
   * @param {(job:Job)=>Promise<string|undefined>} [reply] - Model answers
   * @param {(job:Job)=>boolean} [hold] - Workers that keep running */
  async function serve(reply, hold) {
    for (const nodeId of hooks.nodes ?? ['node']) {
      // A satellite's requests say that it takes no file projects, which
      // is also how the queue knows that Vespiary writes no commits there.
      const ask = hooks.satellites?.includes(nodeId)
        ? { nodeId, noFileProjects: true }
        : { nodeId };
      let job = await queue.lease(ask);
      while (job) {
        if (hold?.(job)) {
          held.push(job);
        } else {
          await perform(job, reply);
        }
        job = await queue.lease(ask);
      }
    }
  }
  /** Finish the workers that kept running. */
  async function release() {
    const running = held;
    held = [];
    for (const job of running) {
      const { state } = await jobs.get(job.id);
      // The executor stops a cancelled worker.
      if (state !== 'cancelled') {
        await perform(job);
      }
    }
  }
  /** Drive one entry until it settles.
   * @param {string} id - Queue entry
   * @param {{answers?:string[][],verdict?:string,authorize?:()=>Promise<void>}} [replies] - Repair workers, lightweight review, and a change during the last check before the push */
  async function drain(id, replies = {}) {
    const { answers = [], verdict = 'BLOCKER' } = replies;
    hooks.authorize = replies.authorize;
    let reviews = 0;
    for (let i = 0; i < 40; i++) {
      await processProject(ctx, p);
      const lane = await readLane(ctx, p);
      const entry = lane.entries.find(e => e.id === id);
      assert.ok(entry);
      if (['landed', 'failed', 'landed-equivalent'].includes(entry.state)) {
        return { entry, reviews };
      }
      await serve(async job => {
        if (job.title.startsWith('Lightweight review')) {
          reviews++;
          return verdict;
        }
        return job.metadata.hunkOnly
          ? JSON.stringify(answers.shift() ?? [])
          : undefined;
      });
    }
    const lane = await readLane(ctx, p);
    const entry = lane.entries.find(item => item.id === id);
    return assert.fail(
      `The entry never settled: ${entry?.reason ?? entry?.state ?? 'missing'}`
    );
  }
  /** Everything the target's history ever contained. */
  const history = () => run('log', '-p', '-m', '--format=commit %s', 'main');
  return {
    t,
    p,
    ctx,
    run,
    work,
    commit,
    submit,
    review,
    publish,
    drain,
    serve,
    release,
    hooks,
    queue,
    source,
    root,
    history,
    jobs,
  };
}

/** @typedef {Awaited<ReturnType<typeof lab>>} Lab */

/** Approved work, each on its own branch from the same start.
 * @param {Lab} repo - Fixture
 * @param {string[]} names - One new file per entry
 * @param {Record<string,Record<string,string>>} [files] - Other content */
export async function submitAll(repo, names, files = {}) {
  const { work, commit, publish, submit, review, run } = repo;
  const start = await run('rev-parse', 'main');
  /** @type {Record<string,string>} */
  const ids = {};
  const items = [];
  for (const name of names) {
    await work('switch', '-qC', name, start);
    await commit(`${name}\n\nVespiary-Job: ${name}`, {
      ...files[name],
      [name]: `${name}\n`,
    });
    const item = await submit(start);
    items.push(item);
    ids[name] = item.id;
  }
  // The target moved on, so nothing can fast-forward.
  await work('switch', '-qC', 'target', start);
  await commit('target', { target: 'target\n' });
  await publish('HEAD');
  for (const item of items) {
    await review(item);
  }
  return ids;
}

/** @param {Lab} repo - Fixture */
export async function entriesOf({ ctx, p }) {
  const lane = await readLane(ctx, p);
  return new Map(lane.entries.map(e => [e.id, e]));
}

/** @param {Lab} repo - Fixture
 * @param {string} id - Queue entry
 * @returns {Promise<any>} The entry as the API and the CLI get it */
export async function shown({ ctx }, id) {
  const [lane] = await lanes(ctx);
  return lane.entries.find(e => e.id === id);
}

/** @param {Lab} repo - Fixture
 * @returns {Promise<string[]>} Titles of every job, without ids */
export async function started({ t }) {
  const jobs = await t.services.jobs.list({ limit: 200 });
  return jobs.map(job => job.title.replace(/ (?:of )?\S+$/, ''));
}

/** Run leader passes and workers until nothing changes any more.
 * @param {Lab} repo - Fixture
 * @param {()=>Promise<boolean>} [until] - Stop earlier */
export async function settle(repo, until) {
  const { ctx, p, serve } = repo;
  for (let i = 0; i < 80; i++) {
    await processProject(ctx, p);
    const done = await until?.();
    if (done) {
      return;
    }
    const lane = await readLane(ctx, p);
    if (
      lane.paused ||
      lane.entries.every(e => ['Failed', 'Retired'].includes(group(e)))
    ) {
      return;
    }
    await serve();
  }
  assert.fail('The queue never settled');
}

/** @param {Lab} repo - Fixture */
export async function subjects({ run }) {
  const log = await run('log', '--reverse', '--format=%s', 'main');
  return log.split('\n');
}

/** @param {Lab} repo - Fixture
 * @param {string} ref - Tested commit */
export async function filesAt({ run }, ref) {
  const out = await run('ls-tree', '--name-only', ref);
  return out.split('\n');
}
