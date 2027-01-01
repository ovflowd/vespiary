/** @import { ReplayReport } from '#executor/conflict-hunks.mjs' */
/** @import { FailureKind, Project, QueueService, JobsService } from '#services/types.d.ts' */
/** @import { FinalizeResult } from '#executor/workspace-types.d.ts' */
/** @import { Entry } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { commandFailure, runCommand } from '#core/process.mjs';
import { finalizeWorkspace } from '#executor/finalize.mjs';
import { git, gitTry } from '#executor/git.mjs';
import { asDaemonReview } from '#test/daemon-review.mjs';
import { addOwner, addPasskey } from '#test/services.mjs';

import { control } from '../control.mjs';
import { completeReport } from '../equivalence.mjs';
import { lanes } from '../merge.mjs';
import { digest, policyFor } from '../policy.mjs';
import { processProject } from '../processor.mjs';
import { grantScope } from '../standing-grant.mjs';
import { readLane } from '../state.mjs';
import { group } from '../summary.mjs';
import { checkoutOf, commitAt, repository, targetOf } from './merge-repo.mjs';
import { completeQueuedJob, createQueueProject } from './queue-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { QueueHooks } from './types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

const actor = { by: 'test' };

/** Confirm the saved scope as an owner would on the dashboard.
 * @param {Pick<Lab,'ctx'|'p'>} repo - Queue fixture
 * @param {string} [owner] - Owner */
export async function activateGrant({ ctx, p }, owner = 'person:operator') {
  const lane = await readLane(ctx, p);
  const { approvalMode } = await policyFor(ctx, p);
  let passkey;
  if (approvalMode === 'automatic') {
    passkey = await addPasskey(ctx.services, owner.replace('person:', ''));
  }
  await control(
    ctx,
    { action: 'grant', id: p.id, scope: grantScope(lane, false), passkey },
    owner,
    true
  );
}

/** Git as the developer of the fixture runs it, where a test gave a daemon a
 * sandbox: that one is for the daemon's own Git, which the checkout of the
 * fixture is not.
 * @param {string[]} args - Git arguments
 * @param {{cwd:string,env:Record<string,string>}} options - Where, with what
 * @returns {Promise<string>}
 */
const outside = async (args, options) => {
  const result = await runCommand('git', args, options);
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${commandFailure(result)}`);
  }
  return result.stdout;
};

/** Clone the developer checkout with independent author and committer settings.
 * @param {TestServices} t - Scratch home
 * @param {QueueHooks} hooks - Sandbox selection
 * @returns {Promise<{ work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; tip: () => Promise<string>; root: string; env: { PATH: string; HOME: string; TMPDIR: string; GIT_AUTHOR_NAME: string; GIT_AUTHOR_EMAIL: string; GIT_COMMITTER_NAME: string; GIT_COMMITTER_EMAIL: string; }; }>}
 */
const createCheckout = async (t, hooks) => {
  const root = await checkoutOf(t.paths.home);
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: t.paths.home,
    TMPDIR: t.paths.home,
    GIT_AUTHOR_NAME: 'Author',
    GIT_AUTHOR_EMAIL: 'author@example.org',
    GIT_COMMITTER_NAME: 'Author',
    GIT_COMMITTER_EMAIL: 'author@example.org',
  };
  /**
   * @param {string[]} args - Checkout command
   * @returns {Promise<string>}
   */
  const work = async (...args) => {
    const out = await (hooks.sandboxed ? outside : git)(args, {
      cwd: root,
      env,
    });

    return out.trim();
  };
  /** @returns {Promise<string>} The commit that is checked out */
  const tip = () => commitAt(join(root, '.git'), 'HEAD', work);
  /** @param {string} name - Subject
   * @param {Record<string,string>} files - New content
   * @returns {Promise<string>} Commit on the current branch */
  const commit = async (name, files) => {
    for (const [path, text] of Object.entries(files)) {
      await writeFile(join(root, path), text);
    }
    await work('add', '-A');
    await work('commit', '-q', '--allow-empty', '-m', name);
    return tip();
  };

  return { work, commit, tip, root, env };
};

/** Build and publish candidates with the selected signing settings.
 * @param {Awaited<ReturnType<typeof createCheckout>>} checkout - Worker checkout
 * @param {QueueHooks} hooks - Scripted repairs and publication
 * @returns {(job: Job & { leaseToken: string; }) => Promise<{ failure: string; committed: boolean; } | { baseCommit: any; mergeBranch: string; gitError: string | null; pushed: boolean; replay?: ReplayReport; subjectBody?: string; issueText?: string; branch?: string; landedTip?: string; securityAlert?: boolean; failureKind?: FailureKind; unanswered?: boolean; kept?: string; retryable?: boolean; commit: string | null; commits: number; diffStat?: string; testsOnlyFix?: boolean; committed: boolean; failure?: undefined; }>}
 */
const createIntegrator = ({ work, root, env }, hooks) => {
  /** The candidate as this fixture's own checkout builds it.
   * @param {Job & {leaseToken:string}} job - Integration
   * @param {string[][]} [signing] - Settings that sign its commits
   * @returns {Promise<{ result: FinalizeResult; from: string; }>}
   */
  const build = async (job, signing) => {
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
  };
  /**
   * @param {Job & {leaseToken:string}} job - Integration
   * @returns {Promise<{ failure: string; committed: boolean; } | { baseCommit: any; mergeBranch: string; gitError: string | null; pushed: boolean; replay?: ReplayReport; subjectBody?: string; issueText?: string; branch?: string; landedTip?: string; securityAlert?: boolean; failureKind?: FailureKind; unanswered?: boolean; kept?: string; retryable?: boolean; commit: string | null; commits: number; diffStat?: string; testsOnlyFix?: boolean; committed: boolean; failure?: undefined; }>}
   */
  const integrate = async job => {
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
  };

  return integrate;
};

/** @param {Job} job - Simulated worker
 * @returns {object} Single-model usage for repair workers */
function repairUsage(job) {
  if (!job.metadata.hunkOnly) {
    return {};
  }
  let model = job.model === 'haiku' ? 'claude-haiku-4-5' : 'claude-sonnet-4-6';
  if (job.provider === 'codex') {
    model = 'gpt-5.4';
  }
  return { model, repairModel: model };
}

/** Lease and complete checks, integrations and reviews, optionally holding workers.
 * @param {TestServices} t - Fixture
 * @param {string} source - Repository URL
 * @param {QueueHooks} hooks - Worker responses
 * @param {ReturnType<typeof createIntegrator>} integrate - Candidate builder
 * @returns {{ serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; }}
 */
const createWorkers = (
  { services: { queue, jobs } },
  source,
  hooks,
  integrate
) => {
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
        checkRuns: hooks.checkRuns,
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
      metadata: {
        mergeSource: digest(source),
        ...metadata,
        ...repairUsage(job),
      },
    });
  }
  /** @type {(Job & {leaseToken:string})[]} */
  let held = [];
  /** Finish every queued worker like an executor would.
   * @param {(job:Job)=>Promise<string|undefined>} [reply] - Model answers
   * @param {(job:Job)=>boolean} [hold] - Workers that keep running */
  const serve = async (reply, hold) => {
    for (const nodeId of hooks.nodes ?? ['node']) {
      // A satellite's requests say that it takes no file projects, which
      // is also how the queue knows that Vespiary writes no commits there.
      const own = { nodeId, labels: hooks.labels?.[nodeId] };
      const ask = hooks.satellites?.includes(nodeId)
        ? { ...own, noFileProjects: true }
        : own;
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
  };
  /** Finish the workers that kept running. */
  const release = async () => {
    const running = held;
    held = [];
    for (const job of running) {
      const { state } = await jobs.get(job.id);
      // The executor stops a cancelled worker.
      if (state !== 'cancelled') {
        await perform(job);
      }
    }
  };

  return { serve, release };
};

/** Real repositories, queue and executor integration. Only model replies and
 * check results are scripted.
 * @param {TestServices} t - Scratch home
 * @param {object} policy - Queue settings
 * @returns {Promise<{ t: TestServices; p: Project; ctx: ModuleContext; run: (...args: string[]) => Promise<string>; work: (...args: string[]) => Promise<string>; commit: (name: string, files: Record<string, string>) => Promise<string>; submit: (baseCommit: string, parentId?: string, metadata?: Record<string, string>, message?:string) => Promise<{ id: string; head: string; }>; review: ({ id, head }: { id: string; head: string; }, verdict?: string, reportedModel?: string) => Promise<void>; publish: (name: string) => Promise<string>; drain: (id: string, replies?: { answers?: string[][]; verdict?: string; authorize?: () => Promise<void>; approve?: boolean; }) => Promise<{ entry: Entry; reviews: number; asked?: string; }>; serve: (reply?: (job: Job) => Promise<string | undefined>, hold?: (job: Job) => boolean) => Promise<void>; release: () => Promise<void>; hooks: QueueHooks; queue: QueueService; source: string; root: string; history: () => Promise<string>; jobs: JobsService; }>}
 */
export async function lab(t, policy) {
  const repo = await repository(t.paths.home);
  const { source, run } = repo;
  const { queue, jobs } = t.services;
  /** @type {QueueHooks} */
  const hooks = {
    check: async () => 'ok',
    verdict: async () => 'APPROVED',
  };
  const ctx = /** @type {ModuleContext} */ (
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
          /** @type {boolean|'configured'|undefined} */ named
        ) =>
          hooks.required?.(sha, named) ?? true,
    })
  );
  const p = await createQueueProject(t.services, source, {
    review: { enabled: false },
    land: {
      enabled: true,
      requireSignature: false,
      approvalMode: 'standing',
      preparationConcurrency: 1,
      // What a new installation turns on; a test that wants it says so.
      gateRepairAttempts: 0,
      ...policy,
    },
  });
  await addOwner(t, 'operator');
  const standing = /** @type {{approvalMode?:string}} */ (policy);
  if (standing.approvalMode !== 'per-entry') {
    await activateGrant({ ctx, p });
  }

  const checkout = await createCheckout(t, hooks);
  const { root, work, commit, tip } = checkout;
  const integrate = createIntegrator(checkout, hooks);
  const { serve, release } = createWorkers(t, source, hooks, integrate);
  const finish = completeQueuedJob(queue, source, { markRunning: true });
  /** Publish the checkout as finished work.
   * @param {string} baseCommit - Where its reviewer starts
   * @param {string} [parentId] - Continued work
   * @returns {Promise<{ id: string; head: string; }>}
   * @param {Record<string,string>} [metadata] - Recorded job evidence
   * @param {string} [message] - Simulate an executor commit after enqueue
   */
  const submit = async (baseCommit, parentId, metadata, message) => {
    const starter = {
      by: hooks.queuedBy ?? actor.by,
      issueTask: hooks.issueTask,
    };
    const job = await queue.enqueue(
      { project: p.id, title: 'work', prompt: 'edit', parentId, metadata },
      starter
    );
    if (message) {
      await commit(`${message}\n\nVespiary-Job: ${job.id}`, { change: 'work' });
    }
    const head = await tip();
    const branch = `vespiary/${job.id}`;
    const pushed = `${head}:refs/heads/${branch}`;
    if (hooks.unpushed) {
      hooks.unpushed.push(pushed);
    } else {
      await work('push', '-q', 'origin', pushed);
    }
    await finish('Done', {
      committed: Boolean(message),
      subjectBody: message,
      commit: head,
      baseCommit,
      pushed: true,
      mergeBranch: branch,
      reportedModel: metadata?.writtenBy,
      reportedModels: metadata?.writtenBy ? [metadata.writtenBy] : undefined,
    });
    return { id: job.id, head };
  };
  /** @param {{id:string,head:string}} item - Submitted work
   * @param {string} [verdict] - Review outcome
   * @param {string} [reportedModel] - Model that usage names */
  async function review({ id, head }, verdict = 'APPROVED', reportedModel) {
    const queued = await queue.enqueue(
      {
        project: p.id,
        title: 'review',
        prompt: 'review',
        kind: 'review',
        parentId: id,
        mode: 'ro',
      },
      { by: 'person:operator' }
    );
    await asDaemonReview(t.store, queued.id);
    await finish(verdict, { baseCommit: head, reportedModel });
    if (verdict === 'APPROVED') {
      await control(ctx, { action: 'add', id }, 'owner', true);
    }
  }
  /**
   * @param {string} name - Target branch commit to publish
   * @returns {Promise<string>}
   */
  const publish = name => work('push', '-qf', 'origin', `${name}:main`);
  /** Drive one entry until it settles.
   * @param {string} id - Queue entry
   * @param {{answers?:string[][],verdict?:string,authorize?:()=>Promise<void>,approve?:boolean}} [replies] - Repair workers, lightweight review, a change during the last check before the push, and whether the operator approves the landing once asked
   * @returns {Promise<{ entry: Entry; reviews: number; asked?: string; }>} And
   * why the operator was asked
   */
  const drain = async (id, replies = {}) => {
    const { answers = [], verdict = 'BLOCKER', approve } = replies;
    hooks.authorize = replies.authorize;
    let reviews = 0;
    /** @type {string|undefined} */
    let asked;
    for (let i = 0; i < 40; i++) {
      await processProject(ctx, p);
      const lane = await readLane(ctx, p);
      const entry = lane.entries.find(e => e.id === id);
      assert.ok(entry);
      if (['landed', 'failed', 'landed-equivalent'].includes(entry.state)) {
        return { entry, reviews, asked };
      }
      const waits = entry.state === 'needs decision' && entry.decisionRef;
      if (approve && waits && asked === undefined) {
        asked = String(entry.reason);
        const { base: expected, candidate } = entry;
        const input = { action: /** @type {const} */ ('approve'), id };
        await control(
          ctx,
          { ...input, expected, candidate },
          'person:operator',
          true
        );
        continue;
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
  };
  /**
   * Everything the target's history ever contained.
   * @returns {Promise<string>}
   */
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
 * @param {Record<string,Record<string,string>>} [files] - Other content
 * @returns {Promise<Record<string, string>>}
 */
export async function submitAll(repo, names, files = {}) {
  const { work, commit, submit, review, run, hooks } = repo;
  const start = await targetOf(repo.t.paths.home, run);
  /** @type {Record<string,string>} */
  const ids = {};
  const items = [];
  /** @type {string[]} */
  const branches = [];
  hooks.unpushed = branches;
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
  hooks.unpushed = undefined;
  // The target moved on, so nothing can fast-forward.
  await work('switch', '-qC', 'target', start);
  await commit('target', { target: 'target\n' });
  await work('push', '-qf', 'origin', ...branches, 'HEAD:main');
  for (const item of items) {
    await review(item);
  }
  return ids;
}

/**
 * @param {Lab} repo - Fixture
 * @returns {Promise<Map<string, Entry>>}
 */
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

/**
 * @param {Lab} repo - Fixture
 * @returns {Promise<string[]>}
 */
export async function subjects({ run }) {
  const log = await run('log', '--reverse', '--format=%s', 'main');

  return log.split('\n');
}

/** @param {Lab} repo - Fixture
 * @param {string} ref - Tested commit
 * @returns {Promise<string[]>}
 */
export async function filesAt({ run }, ref) {
  const out = await run('ls-tree', '--name-only', ref);

  return out.split('\n');
}
