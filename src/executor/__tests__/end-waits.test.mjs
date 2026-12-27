/** @import { LaunchSpec } from '../wrapper-types.d.ts' */
/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */
/** @import { Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import * as files from 'node:fs/promises';
import { join } from 'node:path';
import { it, mock } from 'node:test';

/** The room that every disk says it has, which a test takes away. */
const disk = { free: 2 ** 40 };
const { default: defaultExport, ...namedExports } = /** @type {any} */ (files);
mock.module('node:fs/promises', {
  defaultExport,
  namedExports: {
    ...namedExports,
    statfs: async () => ({ bavail: disk.free, bsize: 1 }),
  },
});

const { writeFile } = files;
const { createExecutorHarness } = await import('#test/executor.mjs');
const { END_TRIES, JAIL_RETRY_MS } = await import('../constants.mjs');
const { errorKind } = await import('../failure-kind.mjs');
const { credentialWait } = await import('#git/credential-wait.mjs');
const { failPreparation } = await import('../cleanup.mjs');
const { finish } = await import('../finish.mjs');
const { release } = await import('../leasing.mjs');
const { loadState } = await import('../state.mjs');
const { jailBroke } = await import('../jail-health.mjs');
const { dropJail, JailError, useJail } = await import('../git-jail/index.mjs');
const { createRuntime } = await import('../runtime.mjs');
const { exitedJob, queueEdit } = await import('./fixtures/exited-job.mjs');

/** @import { TestContext } from 'node:test' */
/** @import { FinalizeInput, FinalizeResult } from '../types.d.ts' */

/** What Git says when a write finds no room, which names no errno. */
const GIT_FULL =
  "fatal: sha1 file '/repo/.git/index.lock' write error. Out of diskspace";
const REFUSED =
  '#!/bin/sh\necho "bwrap: Can\'t mkdir /newroot: No space left on device" >&2\nexit 1\n';
const saved = { commit: 'a'.repeat(40), commits: 1, committed: true };
/** @type {FinalizeResult} */
const unsaved = {
  commit: null,
  commits: 0,
  committed: false,
  pushed: false,
  error: null,
};

/**
 * A job whose agent succeeded, on a node whose sandbox a test breaks. The
 * workspaces are stubbed, the sandbox is tried for real.
 *
 * @param {TestContext} t - Cleanup
 * @returns {Promise<{ h: ExecutorHarness; runtime: ExecutorRuntime; item: TrackedJob; next: { finalize: Array<Partial<FinalizeResult>>; refreshBase: Array<() => void>; }; job: () => Promise<Job>; sandbox: (program: 'refused' | 'works') => void; }>}
 */
const ended = async t => {
  const h = await createExecutorHarness();
  const { paths, services } = h;
  t.after(async () => {
    dropJail(paths);
    await h.cleanup();
  });
  const programs = {
    works: join(paths.home, 'works'),
    refused: join(paths.home, 'refused'),
  };
  await writeFile(programs.works, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(programs.refused, REFUSED, { mode: 0o700 });
  useJail(paths, programs.works);
  const project = await queueEdit(h, false);
  const leased = await services.queue.lease({ nodeId: h.nodeId });
  assert.ok(leased);
  const runtime = createRuntime(h.ctx, {}, { release() {} });
  Object.assign(runtime, { isolated: true });
  Object.assign(runtime.flags, { running: true, ready: true });
  /** What the stubs do next. */
  const next = {
    /** @type {Array<Partial<FinalizeResult>>} */
    finalize: [],
    /** @type {Array<() => void>} */
    refreshBase: [],
  };
  runtime.workspaces = /** @type {any} */ ({
    repair: async () => [],
    refreshBase: async () => {
      next.refreshBase.shift()?.();
      return null;
    },
    finalize: async () => ({ ...unsaved, ...saved, ...next.finalize.shift() }),
  });
  const item = await exitedJob(h, { ...leased, project }, 0);
  runtime.tracked.set(item.id, item);
  return {
    h,
    runtime,
    item,
    next,
    job: () => services.jobs.get(leased.id),
    /**
     * @param {keyof typeof programs} program - What stands in for bubblewrap
     * @returns {void}
     */
    sandbox: program => useJail(paths, programs[program]),
  };
};

it('takes the words of Git and of SQLite for a full disk', () => {
  assert.equal(errorKind(new Error(GIT_FULL)), 'disk');
  const store = Object.assign(new Error('database or disk is full'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 13,
  });
  assert.equal(errorKind(store), 'disk');
});

for (const [what, error] of /** @type {const} */ ([
  ['the disk fills', GIT_FULL],
  [
    'the sandbox stops working',
    'Git cannot run in its sandbox: bwrap: No space left on device',
  ],
])) {
  it(`keeps a job whose branch cannot be saved because ${what}`, async t => {
    const s = await ended(t);
    const { message } = new Error(error);
    const failureKind = errorKind(
      what === 'the disk fills' ? { message } : new JailError('made up')
    );
    s.next.finalize.push({ ...unsaved, error, failureKind });
    s.next.refreshBase.push(() => s.sandbox('refused'));

    await finish(s.runtime, s.item);
    const waiting = await s.job();
    assert.equal(waiting.state, 'leased', waiting.error ?? '');
    assert.equal(s.item.waitsForGit, true);
    assert.equal(s.runtime.flags.ready, false);
    assert.ok(s.runtime.tracked.has(s.item.id));

    s.sandbox('works');
    s.h.clock.advance(JAIL_RETRY_MS);
    await finish(s.runtime, s.item);
    const done = await s.job();
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 0);
    assert.equal(done.metadata.commit, saved.commit);
  });
}

it('tries the end again when the disk has room by the time anybody looks', async t => {
  const s = await ended(t);
  const failureKind = errorKind({ message: GIT_FULL });
  s.next.finalize.push({ ...unsaved, error: GIT_FULL, failureKind });

  await finish(s.runtime, s.item);
  const waiting = await s.job();
  assert.equal(waiting.state, 'leased', waiting.error ?? '');
  assert.equal(s.runtime.flags.ready, true);

  await finish(s.runtime, s.item);
  const soon = await s.job();
  assert.equal(soon.state, 'leased', 'not tried again at once');
  s.h.clock.advance(JAIL_RETRY_MS);
  await finish(s.runtime, s.item);
  const done = await s.job();
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.attempts, 0);
});

it('waits for room without trying the whole end again, says so and starts nothing', async t => {
  const s = await ended(t);
  t.after(() => {
    disk.free = 2 ** 40;
  });
  disk.free = 4096;
  const failureKind = errorKind({ message: GIT_FULL });
  s.next.finalize.push({ ...unsaved, error: GIT_FULL, failureKind });
  const token = await s.h.services.tokens.create({
    label: 'job',
    role: 'agent',
    scope: `job:${s.item.id}`,
  });
  s.item.state.tokenId = token.id;
  let tried = 0;
  const { finalize } = s.runtime.workspaces;
  s.runtime.workspaces.finalize = async input => {
    tried += 1;
    const result = await finalize(input);
    return result;
  };
  for (let i = 0; i < END_TRIES + 2; i += 1) {
    await finish(s.runtime, s.item);
    s.h.clock.advance(JAIL_RETRY_MS);
  }
  const waiting = await s.job();
  assert.equal(waiting.state, 'leased', waiting.error ?? '');
  assert.equal(tried, 1);
  assert.equal(s.runtime.flags.ready, false);
  const alerts = () => s.h.eventsOf('alert').map(event => event.data.text);
  assert.equal(alerts().length, 1);
  assert.match(
    String(alerts()[0]),
    /^No jobs start on .*Jobs find no room for their work: no space left on device; free space on its disk$/
  );
  const held = await s.h.services.tokens.verify(token.token);
  assert.equal(held, null, 'its token ends with its agent');

  disk.free = 2 ** 40;
  await finish(s.runtime, s.item);
  const done = await s.job();
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.attempts, 0);
  assert.match(String(alerts()[1]), /^Jobs find room for their work again on /);
});

it('starts no jobs on a disk without room, though the sandbox starts', async t => {
  const s = await ended(t);
  t.after(() => {
    disk.free = 2 ** 40;
  });
  const error = new Error('ENOSPC: no space left on device, write');
  const passing = await jailBroke(s.runtime, error);
  assert.equal(passing, false, 'there is room by the time anybody looks');
  assert.equal(s.runtime.flags.ready, true);

  disk.free = 4096;
  const waits = await jailBroke(s.runtime, error);
  assert.equal(waits, true);
  assert.equal(s.runtime.flags.ready, false);
  assert.match(String(s.runtime.flags.notReady), /free space on its disk$/);
});

it('fails a job whose branch still cannot be saved where the sandbox works and the disk has room', async t => {
  const s = await ended(t);
  const failureKind = errorKind({ message: GIT_FULL });
  for (let i = 0; i <= END_TRIES; i += 1) {
    s.next.finalize.push({ ...unsaved, error: GIT_FULL, failureKind });
  }

  for (let i = 0; i < END_TRIES; i += 1) {
    await finish(s.runtime, s.item);
    s.h.clock.advance(JAIL_RETRY_MS);
  }
  const waiting = await s.job();
  assert.equal(waiting.state, 'leased', waiting.error ?? '');
  await finish(s.runtime, s.item);
  const done = await s.job();
  assert.equal(done.state, 'failed');
  assert.match(String(done.error), /Out of diskspace/);
});

it('asks once whether the sandbox works when the target cannot be checked', async t => {
  const s = await ended(t);
  s.next.refreshBase.push(() => {
    s.sandbox('refused');
    // Whoever asks a second time finds a sandbox that works again.
    setImmediate(() => s.sandbox('works'));
    throw new JailError('made up');
  });

  await finish(s.runtime, s.item);
  const waiting = await s.job();
  assert.equal(waiting.state, 'leased', waiting.error ?? '');
  assert.equal(s.item.waitsForGit, true);
  assert.ok(s.runtime.tracked.has(s.item.id), 'the job is still tracked');

  s.h.clock.advance(JAIL_RETRY_MS);
  await finish(s.runtime, s.item);
  const done = await s.job();
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.attempts, 0);
});

it('waits for Git credentials before launch without charging an attempt', async t => {
  const s = await ended(t);
  const { queue } = s.h.services;
  await failPreparation(s.runtime, s.item, credentialWait('waiting for Git'));
  const waiting = await s.job();
  assert.equal(waiting.state, 'queued');
  assert.equal(waiting.attempts, 0);
  assert.equal(waiting.error, 'waiting for Git');
  assert.equal(waiting.failureKind, 'git-credentials');
  const early = await queue.lease({ nodeId: s.h.nodeId });
  assert.equal(early, null);
  s.h.clock.advance(30_000);
  const resumed = await queue.lease({ nodeId: s.h.nodeId });
  assert.ok(resumed);
  const running = await queue.markRunning(resumed.id, resumed.leaseToken);
  assert.equal(running.error, null);
  assert.equal(resumed.attempts, 0);
  const failed = await queue.fail(resumed.id, resumed.leaseToken, {
    kind: 'start',
    error: 'waiting for Git',
  });
  assert.equal(failed.attempts, 1);
});

for (const stage of ['job', 'push']) {
  it(`keeps finished work while the ${stage} grant lacks a credential`, async t => {
    const s = await ended(t);
    s.item.state.push = true;
    const { grant } = s.runtime.git;
    let blocked = true;
    s.runtime.git.grant = async (item, purpose) => {
      if (blocked && purpose === stage) {
        throw credentialWait('waiting for Git');
      }
      return grant(item, purpose);
    };
    s.next.finalize.push({ pushed: false }, { pushed: true });
    await finish(s.runtime, s.item);
    const waiting = await s.job();
    assert.equal(waiting.state, 'leased');
    assert.equal(s.item.waitsForGit, true);
    assert.equal(s.next.finalize.length, 1);
    assert.equal(s.item.state.pendingPush?.commit, saved.commit);
    blocked = false;
    s.h.clock.advance(30_000);
    await finish(s.runtime, s.item);
    const done = await s.job();
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.metadata.pushed, true);
    assert.equal(done.attempts, 0);
  });
}

it('ends provider access before waiting to push refreshed work', async t => {
  const { h, runtime, item, job } = await ended(t);
  const target = 'c'.repeat(40);
  const login = join(h.paths.job(item.id).dir, 'provider-login');
  await writeFile(login, 'fake');
  item.state.secretFiles.push(login);
  item.state.push = true;
  item.continuation = {
    env: {},
    args: [],
    spec: /** @type {LaunchSpec} */ ({}),
  };
  const { grant } = runtime.git;
  let blocked = true;
  let accessAtPush = false;
  runtime.git.grant = async (tracked, purpose) => {
    if (blocked && purpose === 'push') {
      accessAtPush = Boolean(tracked.continuation);
      throw credentialWait('waiting for Git');
    }
    const result = await grant(tracked, purpose);
    return { ...result, checkedLater: true };
  };
  runtime.workspaces.refreshBase = async () => (blocked ? target : null);
  runtime.workspaces.compareTarget = async workspace => ({
    tested: workspace.baseCommit,
    conflicts: [],
  });
  runtime.workspaces.integrateTarget = async workspace => ({
    ...workspace,
    baseCommit: target,
  });
  /** @type {Array<string | null | undefined>} */
  const pushes = [];
  runtime.workspaces.finalize = async input => {
    pushes.push(input.pendingPush?.commit);
    return { ...unsaved, ...saved, pushed: input.push };
  };

  await finish(runtime, item);
  const state = await loadState(h.paths, item.id);
  assert.equal(state?.workspace?.baseCommit, target);
  assert.equal(state?.pendingPush?.commit, saved.commit);
  assert.equal(state?.pushCredentialRetries, 1);
  assert.equal(accessAtPush, false);
  assert.equal(item.continuation, undefined);
  await assert.rejects(files.access(login), { code: 'ENOENT' });

  blocked = false;
  h.clock.advance(30_000);
  await finish(runtime, item);
  const done = await job();
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.metadata.baseCommit, target);
  assert.equal(done.metadata.pushed, true);
  assert.deepEqual(pushes, [undefined, saved.commit]);
});

it('releases the only slot after saving finished work without Git credentials', async t => {
  for (const stage of ['job', 'push']) {
    for (const commits of [0, 1]) {
      await t.test(
        `${stage} grant refused with ${commits} commits`,
        async sub => {
          const s = await ended(sub);
          const { item, runtime, h } = s;
          const { queue } = h.services;
          await queue.markRunning(item.id, item.token);
          item.state.push = true;
          const { grant } = runtime.git;
          runtime.git.grant = async (job, purpose) => {
            if (purpose === stage) {
              throw credentialWait('git credential expired');
            }
            return grant(job, purpose);
          };
          runtime.release = job => {
            runtime.flags.running = false;
            release(runtime, job);
          };
          const other = await queue.enqueue(
            {
              project: 'demo',
              title: 'Next',
              prompt: 'Go.',
              provider: 'claude',
            },
            { by: 'test' }
          );
          const node = { nodeId: h.nodeId, capacity: 1 };
          const blocked = await queue.lease(node);
          assert.equal(blocked, null);
          const local = sub.mock.method(
            runtime.workspaces,
            'finalize',
            /** @param {FinalizeInput} input - Local commit request
             * @returns {Promise<FinalizeResult>} Local result */
            async input => {
              assert.equal(input.push, false);
              assert.equal(input.pin, true);
              return {
                ...unsaved,
                ...saved,
                commits,
                committed: Boolean(commits),
              };
            }
          );
          await finish(runtime, item);
          assert.equal(local.mock.callCount(), 1);
          const retries = commits ? 4 : 0;
          for (let retry = 1; retry <= retries; retry++) {
            const state = await loadState(h.paths, item.id);
            assert.equal(state?.pendingPush?.commit, saved.commit);
            assert.equal(state?.pushCredentialRetries, retry);
            await queue.heartbeat(item.id, item.token);
            h.clock.advance(30_000);
            await finish(runtime, item);
          }
          const done = await s.job();
          assert.equal(done.state, 'succeeded', done.error ?? '');
          assert.equal(done.attempts, 0);
          assert.equal(done.metadata.commits, commits);
          assert.equal(local.mock.callCount(), 1);
          assert.equal(h.eventsOf('alert').length, commits);
          if (commits) {
            assert.equal(done.metadata.commit, saved.commit);
            assert.match(
              done.pushError ?? '',
              /credential expired.*Push again/
            );
          } else {
            assert.equal(done.pushError, null);
          }
          assert.equal(runtime.tracked.size, 0);
          const next = await queue.lease(node);
          assert.equal(next?.id, other.id);
        }
      );
    }
  }
});
