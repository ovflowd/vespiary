/** @import { TestContext } from 'node:test' */
/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Job } from '#services/models.d.ts' */
/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { it } from 'node:test';

import { unavailable, VespiaryError } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { CREDENTIAL_RETRY_MS } from '#git/credential-wait.mjs';
import { generateSshKey, keyTools } from '#git/keys.mjs';
import { CommitUnknown, StoreAway } from '#store/errors.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  git,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { SETTLE_ATTEMPTS } from '../constants.mjs';
import { finish } from '../finish.mjs';
import { release } from '../leasing.mjs';
import { createRuntime } from '../runtime.mjs';
import { saveState, stateFile } from '../state.mjs';
import { exitedJob, queueEdit } from './fixtures/exited-job.mjs';

const saved = {
  commit: 'a'.repeat(40),
  commits: 1,
  committed: true,
  pushed: false,
  error: null,
};

/**
 * A job whose agent succeeded, on a node whose database a test takes away.
 *
 * @param {TestContext} t - Cleanup and mocks
 * @returns {Promise<{ h: ExecutorHarness, runtime: ExecutorRuntime, item: TrackedJob, away: (tries: number) => void }>}
 * The job, and how to make the next tries of the store fail
 */
const ended = async t => {
  const h = await createExecutorHarness();
  t.after(() => h.cleanup());
  const project = await queueEdit(h, false);
  const leased = await h.services.queue.lease({ nodeId: h.nodeId });
  assert.ok(leased);
  const runtime = createRuntime(
    h.ctx,
    { retryMs: 1 },
    { release: item => release(runtime, item) }
  );
  runtime.flags.running = true;
  runtime.workspaces = /** @type {any} */ ({
    repair: async () => [],
    refreshBase: async () => null,
    finalize: async () => saved,
  });
  const item = await exitedJob(h, { ...leased, project }, 0);
  runtime.tracked.set(item.id, item);
  await saveState(runtime.paths, item);
  let left = 0;

  for (const name of /** @type {const} */ (['all', 'get', 'run', 'tx'])) {
    const real = /** @type {(...args: any[]) => any} */ (h.store[name]);
    t.mock.method(h.store, name, async (/** @type {any[]} */ ...args) => {
      if (left > 0) {
        left -= 1;
        throw new StoreAway(new Error('connect ECONNREFUSED'));
      }
      const result = await real(...args);
      return result;
    });
  }

  return {
    h,
    runtime,
    item,
    away: tries => {
      left = tries;
    },
  };
};

it('keeps the result of a job whose usage cannot be recorded until the database is back', async t => {
  const s = await ended(t);
  const { status } = s.h.paths.job(s.item.id);
  const text = await readFile(status, 'utf8');
  const usage = [
    {
      model: 'claude-opus-4-6',
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
    },
  ];
  await writeFile(status, JSON.stringify({ ...JSON.parse(text), usage }));
  s.away(Infinity);

  await finish(s.runtime, s.item);

  assert.ok(s.runtime.tracked.has(s.item.id), 'it is still tracked');
  const kept = await pathExists(stateFile(s.runtime.paths, s.item.id));
  assert.ok(kept, 'a restart would find it as well');

  s.away(0);
  await finish(s.runtime, s.item);
  assert.ok(s.runtime.tracked.has(s.item.id), 'not tried again at once');
  s.h.clock.advance(CREDENTIAL_RETRY_MS);
  await finish(s.runtime, s.item);

  const job = await s.h.services.jobs.get(s.item.id);
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(job.resultSummary, 'Done');
  const row = await s.h.store.get('SELECT count(*) AS n FROM usage');
  assert.equal(row?.n, 1);
  assert.equal(s.runtime.tracked.has(s.item.id), false);
});

for (const [what, error] of /** @type {const} */ ([
  ['database is away', new StoreAway(new Error('connect ECONNREFUSED'))],
  ['primary cannot be reached', unavailable('primary answered HTTP 502')],
])) {
  it(`goes on trying to record a result however long the ${what}`, async t => {
    const s = await ended(t);
    const { queue } = s.h.services;
    const { complete } = queue;
    let tries = 0;
    t.mock.method(
      s.runtime.queue,
      'complete',
      async (/** @type {Parameters<typeof complete>} */ ...args) => {
        tries += 1;
        if (tries <= SETTLE_ATTEMPTS + 2) {
          throw error;
        }
        const job = await complete(...args);
        return job;
      }
    );

    await finish(s.runtime, s.item);

    const job = await s.h.services.jobs.get(s.item.id);
    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(tries, SETTLE_ATTEMPTS + 3);
  });
}

it('counts only the tries that failed for another reason', async t => {
  const s = await ended(t);
  const { complete } = s.h.services.queue;
  let tries = 0;
  t.mock.method(
    s.runtime.queue,
    'complete',
    async (/** @type {Parameters<typeof complete>} */ ...args) => {
      tries += 1;
      if (tries < SETTLE_ATTEMPTS + 2) {
        throw new StoreAway(new Error('connect ECONNREFUSED'));
      }
      if (tries === SETTLE_ATTEMPTS + 2) {
        throw new Error('canceling statement due to statement timeout');
      }
      const job = await complete(...args);
      return job;
    }
  );

  await finish(s.runtime, s.item);

  const job = await s.h.services.jobs.get(s.item.id);
  assert.equal(job.state, 'succeeded', job.error ?? '');
});

it('ends the tries of a job that was cancelled meanwhile', async t => {
  const s = await ended(t);
  let tries = 0;
  t.mock.method(s.runtime.queue, 'complete', async () => {
    tries += 1;
    if (tries === 3) {
      s.item.stopping = 'cancelled';
    }
    throw unavailable('primary answered HTTP 502');
  });

  await finish(s.runtime, s.item);

  assert.equal(tries, 3);
  assert.equal(s.runtime.tracked.has(s.item.id), false);
});

it('raises no alert when only the answer to its result was lost', async t => {
  const s = await ended(t);
  const { complete } = s.h.services.queue;
  let tries = 0;
  t.mock.method(
    s.runtime.queue,
    'complete',
    async (/** @type {Parameters<typeof complete>} */ ...args) => {
      tries += 1;
      const job = await complete(...args);
      if (tries === 1) {
        throw new CommitUnknown(new StoreAway(new Error('read ECONNRESET')));
      }
      return job;
    }
  );

  await finish(s.runtime, s.item);

  const job = await s.h.services.jobs.get(s.item.id);
  assert.equal(job.state, 'succeeded', job.error ?? '');
  assert.equal(tries, 2);
  assert.deepEqual(s.h.eventsOf('alert'), []);
});

/** The same error as a satellite gets it from the primary. */
const { code, message, details } = new StoreAway(null).toJSON();
const overTheNetwork = new VespiaryError(code, message, { details });

for (const [purpose, where, error] of /** @type {const} */ ([
  ['job', 'here', new StoreAway(new Error('connect ECONNREFUSED'))],
  ['push', 'here', new StoreAway(new Error('connect ECONNREFUSED'))],
  ['job', 'on the primary', overTheNetwork],
  ['push', 'on the primary', overTheNetwork],
])) {
  it(`finishes a job later when the database ${where} goes away before the ${purpose} grant`, async t => {
    const s = await ended(t);
    s.item.state.push = true;
    const { grant } = s.runtime.git;
    let away = true;
    s.runtime.git.grant = async (item, asked) => {
      if (away && asked === purpose) {
        throw error;
      }
      const granted = await grant(item, asked);
      return granted;
    };

    await finish(s.runtime, s.item);
    const waiting = await s.h.services.jobs.get(s.item.id);
    assert.equal(waiting.state, 'leased', waiting.error ?? '');

    away = false;
    s.h.clock.advance(CREDENTIAL_RETRY_MS);
    await finish(s.runtime, s.item);
    const job = await s.h.services.jobs.get(s.item.id);
    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(job.attempts, 0);
    assert.equal(job.metadata.commit, saved.commit);
  });
}

/**
 * Runs a job with real Git and a key that Vespiary holds, while one call of the
 * store fails.
 *
 * @param {(h: ExecutorHarness, fail: () => void) => void} arm - Has one call
 * run `fail`, which throws the first time
 * @returns {Promise<{ job: Job, pushed: string, alerts: VespiaryEvent[] }>} The
 * job, its branch at the host, and the alerts
 */
const runWithGit = async arm => {
  await using h = await createExecutorHarness({
    agentEnv: { FAKE_AGENT_COMMIT: 'Its own commit' },
  });
  const source = await createSourceRepo();
  h.track(source);
  const key = await generateSshKey(keyTools(), 'bot@example.com');
  await h.services.git.createProfile({
    name: 'bot',
    userName: 'Bot',
    userEmail: 'bot@example.com',
    signing: 'ssh',
    secret: key.privateKey,
    publicKey: key.publicKey,
    isDefault: true,
  });
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: `file://${source}`,
    pushBranches: true,
    // Left over for the executor to commit.
    setupCommand: 'echo generated > setup-output.txt',
  });
  const { id } = await h.services.queue.enqueue(
    { project: 'demo', title: 'Edit', prompt: 'Go.', provider: 'claude' },
    { by: 'test' }
  );
  let failed = false;
  arm(h, () => {
    if (!failed) {
      failed = true;
      throw new StoreAway(new Error('connect ECONNREFUSED'));
    }
  });
  const executor = h.executor({ retryMs: 1 });
  await executor.start();

  try {
    await waitUntil(() => failed, { what: 'the store to fail' });
    await waitUntil(
      async () => {
        h.clock.advance(1000);
        const { state } = await h.services.jobs.get(id);
        return state === 'succeeded' || state === 'failed';
      },
      { what: 'the job to end' }
    );
  } finally {
    await executor.stop();
  }

  const job = await h.services.jobs.get(id);
  const branch = String(job.metadata.mergeBranch);

  return {
    job,
    pushed: git(source, ['rev-parse', '--verify', branch]),
    alerts: h.eventsOf('alert'),
  };
};

for (const [when, arm] of /** @type {const} */ ([
  [
    'while its commits are signed',
    (
      /** @type {ExecutorHarness} */ { services: { audit } },
      /** @type {() => void} */ fail
    ) => {
      const { record } = audit;
      audit.record = async entry => {
        if (entry.action === 'git.sign') {
          fail();
        }
        const id = await record(entry);
        return id;
      };
    },
  ],
  [
    'while its final commits are noted',
    (
      /** @type {ExecutorHarness} */ { services: { queue } },
      /** @type {() => void} */ fail
    ) => {
      const { recordFinalCommit } = queue;
      let calls = 0;
      queue.recordFinalCommit = async (...args) => {
        calls += 1;
        // The first one notes where the branch starts.
        if (calls > 1) {
          fail();
        }
        await recordFinalCommit(...args);
      };
    },
  ],
  [
    'right after its push',
    (
      /** @type {ExecutorHarness} */ { services: { reviews } },
      /** @type {() => void} */ fail
    ) => {
      const { observe } = reviews;
      reviews.observe = async (...args) => {
        fail();
        await observe(...args);
      };
    },
  ],
])) {
  it(`pushes a job once when the database goes away ${when}`, async () => {
    const { job, pushed, alerts } = await runWithGit(arm);

    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(job.attempts, 0);
    assert.equal(job.metadata.pushed, true, job.pushError ?? '');
    assert.equal(job.metadata.committed, true);
    assert.equal(job.metadata.commit, pushed);
    assert.deepEqual(alerts, []);
  });
}
