/** @import { Job as JobType } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { describe, it, mock } from 'node:test';

import {
  TOKEN_REFUSED,
  unauthenticated,
  unavailable,
  VespiaryError,
} from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { LEASE_TTL_MS } from '#services/constants.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import * as limits from '../limits.mjs';
import { stateDir, stateFile } from '../state.mjs';

/** @import { QueueService } from '#services/types.d.ts' */
/** @import { PidInfo } from '../types.d.ts' */

/**
 * Asks for each lease on its own, as a satellite asks its primary.
 *
 * @param {QueueService} queue - The queue to change
 */
const renewOneByOne = queue => {
  queue.heartbeats = leases =>
    leases.map(({ id, token }) => queue.heartbeat(id, token));
};

// The replacement lease needs room while the first attempt still holds its
// reservation. Pin the reading before the harness imports the leasing loop.
const total = 16 * 2 ** 30;
mock.module('../limits.mjs', {
  namedExports: {
    ...limits,
    hostMemory: async () => ({ total, available: total }),
  },
});

const {
  FAKE_AGENT,
  cleanupExecutors,
  waitForStateRemoval,
  createExecutorHarness,
  createSourceRepo,
  isAlive,
  waitForState,
} = await import('#test/executor.mjs');

/** What doctor says when the node has to join again. */
const REFUSED_TOKEN =
  /primary refuses this node's token.*restart the daemon if.*join again.*new one/;

/** A failure that says nothing of the token: the lease may well be good. */
const TEMPORARY = /** @type {const} */ ([
  ['cannot be reached', () => unavailable('primary unreachable')],
  [
    'gets a request without the token',
    () => unauthenticated('authentication required'),
  ],
]);

/**
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @param {Record<string, string>} agentEnv
 * @param {{ maxAttempts?: number, setupCommand?: string, provider?: 'claude' | 'codex' }} [options]
 * @returns {Promise<JobType>}
 */
async function enqueueJob(h, agentEnv, options = {}) {
  const source = await createSourceRepo();
  h.track(source);
  await h.agentEnv(agentEnv);
  await h.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source,
    setupCommand: options.setupCommand ?? null,
  });
  return h.services.queue.enqueue(
    {
      project: 'demo',
      title: 'Job',
      prompt: 'x',
      provider: options.provider ?? 'claude',
      maxAttempts: options.maxAttempts ?? 3,
    },
    { by: 'test' }
  );
}

/**
 * @param {Awaited<ReturnType<typeof createExecutorHarness>>} h
 * @param {string} jobId
 * @param {number} [notPid]  wait for an attempt other than this wrapper
 * @returns {Promise<PidInfo & { agentPid: number; }>}
 */
async function agentOf(h, jobId, notPid) {
  /** @type {PidInfo | null} */
  let info = null;
  await waitUntil(
    async () => {
      info = await readJson(h.paths.job(jobId).pidfile, null);
      return Boolean(info?.agentPid) && info?.pid !== notPid;
    },
    { what: 'agent pid' }
  );
  return /** @type {PidInfo & { agentPid: number }} */ (
    /** @type {unknown} */ (info)
  );
}

describe('executor resilience', () => {
  it('starts a job leased again while its previous attempt still stops only once that attempt is gone', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, { FAKE_AGENT_SLEEP_MS: '3000' });
    // Isolate deferred launch from the independent local lease fence.
    const executor = h.executor({
      heartbeatMs: 60_000,
      leaseTtlMs: 3 * LEASE_TTL_MS,
    });
    cleanupExecutors(t, h, executor);
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const first = await agentOf(h, job.id);

    h.clock.advance(LEASE_TTL_MS + 1);
    await h.services.queue.reclaimExpired();
    // The requeue event starts a leasing pass of its own; poke may return while
    // that one still runs.
    await executor.poke();
    await waitUntil(
      async () => {
        const status = await executor.status();
        return status.deferred.includes(job.id);
      },
      { what: 'the new lease to wait for the old attempt' }
    );
    assert.ok(isAlive(first.agentPid));

    await executor.beat();
    const second = await agentOf(h, job.id, first.pid);
    assert.equal(
      isAlive(first.agentPid),
      false,
      'the first agent is gone before the second starts'
    );
    assert.notEqual(second.agentPid, first.agentPid);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
  });

  it('keeps renewing the lease while it commits and records the result', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, {});
    const queue = h.services.queue;
    const heartbeat = queue.heartbeat.bind(queue);
    const complete = queue.complete.bind(queue);
    let beats = 0;
    let beatsWhileFinishing = 0;
    queue.heartbeat = async (id, token) => {
      beats += 1;
      return heartbeat(id, token);
    };
    queue.complete = async (id, token, result) => {
      const before = beats;
      await waitUntil(async () => beats > before, {
        what: 'a heartbeat while finishing',
      });
      beatsWhileFinishing = beats - before;
      return complete(id, token, result);
    };
    const executor = h.executor({ heartbeatMs: 50 });
    cleanupExecutors(t, h, executor);
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.ok(beatsWhileFinishing > 0);
  });

  it('starts while the queue is unreachable and leases nothing until it has reattached', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, {});
    const queue = h.services.queue;
    const leasedBy = queue.leasedBy.bind(queue);
    let failures = 2;
    queue.leasedBy = async nodeId => {
      if (failures > 0) {
        failures -= 1;
        throw unavailable('primary unreachable');
      }
      return leasedBy(nodeId);
    };
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await executor.start();
    const before = await executor.status();
    assert.equal(before.ready, false);
    const queued = await h.services.jobs.get(job.id);
    assert.equal(
      queued.state,
      'queued',
      'nothing is leased before reattach succeeded'
    );
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(failures, 0);
  });

  const outages = {
    'while the queue is unreachable': () => unavailable('primary unreachable'),
    "when the primary's database fails (E_INTERNAL)": () =>
      new VespiaryError('E_INTERNAL', 'database is locked'),
  };
  for (const [when, outage] of Object.entries(outages)) {
    it(`retries recording a result ${when}`, async t => {
      const h = await createExecutorHarness();
      const job = await enqueueJob(h, {});
      const queue = h.services.queue;
      const complete = queue.complete.bind(queue);
      let failures = 2;
      queue.complete = async (id, token, result) => {
        if (failures > 0) {
          failures -= 1;
          throw outage();
        }
        return complete(id, token, result);
      };
      const executor = h.executor({ retryMs: 20 });
      cleanupExecutors(t, h, executor);
      await executor.start();
      const done = await waitForState(h.services, job.id, [
        'succeeded',
        'failed',
        'parked',
      ]);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      assert.equal(failures, 0);
    });
  }

  it('does not retry recording a result the queue rejects as invalid', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, {});
    let calls = 0;
    h.services.queue.complete = async () => {
      calls += 1;
      throw new VespiaryError('E_INVALID', 'resultText: too long');
    };
    const executor = h.executor({ retryMs: 20 });
    cleanupExecutors(t, h, executor);
    await executor.start();
    await waitUntil(() => calls > 0, { what: 'the result to be recorded' });
    await waitForStateRemoval(stateFile(h.paths, job.id), {
      what: "the job's state to go",
    });
    assert.equal(calls, 1, 'a rejected request is not sent again');
  });

  it('stops a job whose lease it could not renew before the lease runs out', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, { FAKE_AGENT_SLEEP_MS: '5000' });
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const info = await agentOf(h, job.id);
    h.services.queue.heartbeat = async () => {
      throw unavailable('primary unreachable');
    };
    h.clock.advance(LEASE_TTL_MS - 2000);
    await executor.check();
    await waitUntil(async () => !isAlive(info.agentPid), {
      what: 'the fenced agent to stop',
    });
    await waitForStateRemoval(stateFile(h.paths, job.id), {
      what: "the fenced job's state to go",
    });
    const after = await h.services.jobs.get(job.id);
    assert.equal(
      after.state,
      'running',
      "nothing is recorded: the lease is not this node's any more"
    );
  });

  it('stops an agent whose lease went elsewhere while the daemon was down', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, { FAKE_AGENT_SLEEP_MS: '5000' });
    const first = h.executor();
    const second = h.executor();
    cleanupExecutors(t, h, first, second);
    await first.start();
    await waitForState(h.services, job.id, ['running']);
    const orphan = await agentOf(h, job.id);
    await first.stop();
    h.clock.advance(LEASE_TTL_MS + 1);
    await h.services.queue.reclaimExpired();
    await h.services.queue.cancel(job.id, { by: 'test' });

    await second.start();
    await waitUntil(async () => !isAlive(orphan.agentPid), {
      what: 'the orphaned agent to stop',
    });
    await waitForStateRemoval(stateFile(h.paths, job.id), {
      what: "the orphan's state to go",
    });
  });

  // The primary ends a removed node's token, so its orphans cannot be told
  // apart by asking for the jobs it still holds.
  for (const [why, failure, stops] of /** @type {const} */ ([
    ['refuses the node token', () => unauthenticated(TOKEN_REFUSED), true],
    ...TEMPORARY.map(
      ([name, error]) => /** @type {const} */ ([name, error, false])
    ),
  ])) {
    it(`${stops ? 'stops' : 'leaves'} an agent left by the last daemon when the primary ${why}`, async t => {
      const h = await createExecutorHarness();
      const job = await enqueueJob(h, { FAKE_AGENT_SLEEP_MS: '30000' });
      const first = h.executor();
      const second = h.executor();
      await first.start();
      await waitForState(h.services, job.id, ['running']);
      const orphan = await agentOf(h, job.id);
      const pids = [orphan.pid, orphan.agentPid];
      t.after(async () => {
        // Whatever still runs would write to the home while it is deleted.
        for (const pid of pids.filter(isAlive)) {
          process.kill(-pid, 'SIGKILL');
        }
        await waitUntil(() => !pids.some(isAlive), {
          what: 'the processes to die',
        });
        await first.stop();
        await second.stop();
        await h.cleanup();
      });
      await first.stop();
      h.clock.advance(LEASE_TTL_MS + 1);
      await h.services.queue.reclaimExpired();
      h.services.queue.leasedBy = async () => {
        throw failure();
      };

      await second.start();
      const status = await second.status();
      assert.equal(status.ready, false, 'it leases nothing');
      assert.match(
        String(status.notReady),
        stops ? REFUSED_TOKEN : new RegExp(failure().message)
      );
      assert.equal(status.jobs.length, stops ? 1 : 0);

      if (!stops) {
        assert.ok(isAlive(orphan.agentPid));
        return;
      }

      await waitUntil(async () => !isAlive(orphan.agentPid), {
        what: 'the orphaned agent to stop',
      });
      await waitUntil(
        async () => {
          const left = await pathExists(stateFile(h.paths, job.id));
          return !left;
        },
        { what: "the orphan's state to go" }
      );
    });
  }

  it('stops asking for jobs while the primary refuses the node token, and leases again once it is accepted', async t => {
    const h = await createExecutorHarness();
    const { queue } = h.services;
    const lease = queue.lease.bind(queue);
    const leasedBy = queue.leasedBy.bind(queue);
    let refused = false;
    const asked = { lease: 0, leasedBy: 0 };
    queue.lease = async request => {
      if (refused) {
        asked.lease += 1;
        throw unauthenticated(TOKEN_REFUSED);
      }
      return lease(request);
    };
    queue.leasedBy = async nodeId => {
      if (refused) {
        asked.leasedBy += 1;
        throw unauthenticated(TOKEN_REFUSED);
      }
      return leasedBy(nodeId);
    };
    // Only `poke()` runs a pass.
    const executor = h.executor({ pollMs: 60_000 });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    const before = await executor.status();
    assert.equal(before.ready, true);

    refused = true;
    await waitUntil(
      async () => {
        await executor.poke();
        return asked.lease > 0;
      },
      { what: 'the refused lease' }
    );
    const status = await executor.status();
    assert.equal(status.ready, false);
    assert.match(String(status.notReady), REFUSED_TOKEN);

    for (let pass = 0; pass < 30; pass += 1) {
      await executor.poke();
    }
    assert.equal(asked.lease, 1, 'it asks for no more jobs');
    assert.ok(asked.leasedBy <= 5, `backs off: ${asked.leasedBy} tries`);

    refused = false;
    const job = await enqueueJob(h, {});
    await waitUntil(
      async () => {
        await executor.poke();
        const { ready } = await executor.status();
        return ready;
      },
      { what: 'the executor to be ready again' }
    );
    const after = await executor.status();
    assert.equal(after.notReady, null);
    await executor.poke();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
  });

  it('stops a job, and starts none waiting for it, once the primary refuses the node token', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, { FAKE_AGENT_SLEEP_MS: '30000' });
    // Only `beat()` renews, and the local fence stays out of the way.
    const executor = h.executor({
      heartbeatMs: 60_000,
      leaseTtlMs: 3 * LEASE_TTL_MS,
    });
    t.after(async () => {
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const info = await agentOf(h, job.id);
    h.clock.advance(LEASE_TTL_MS + 1);
    await h.services.queue.reclaimExpired();
    await waitUntil(
      async () => {
        await executor.poke();
        const { deferred } = await executor.status();
        return deferred.includes(job.id);
      },
      { what: 'the new lease to wait for the old attempt' }
    );
    renewOneByOne(h.services.queue);
    h.services.queue.heartbeat = async () => {
      throw unauthenticated(TOKEN_REFUSED);
    };

    await executor.beat();
    const { jobs, deferred } = await executor.status();
    assert.equal(jobs[0]?.stopping, 'lost');
    assert.deepEqual(deferred, []);
    await waitUntil(
      async () => {
        const status = await executor.status();
        return status.jobs.length === 0;
      },
      { what: 'the job to be let go' }
    );
    assert.equal(isAlive(info.agentPid), false);
    const left = await agentOf(h, job.id);
    assert.equal(left.agentPid, info.agentPid, 'no new attempt started');
  });

  for (const [why, failure] of TEMPORARY) {
    it(`keeps a job, and the one waiting for it, when a renewal ${why}`, async t => {
      const h = await createExecutorHarness();
      const job = await enqueueJob(h, { FAKE_AGENT_SLEEP_MS: '30000' });
      // Only `beat()` renews, and the local fence stays out of the way.
      const executor = h.executor({
        heartbeatMs: 60_000,
        leaseTtlMs: 3 * LEASE_TTL_MS,
      });
      t.after(async () => {
        await executor.stop();
        await h.cleanup();
      });
      await executor.start();
      await waitForState(h.services, job.id, ['running']);
      const info = await agentOf(h, job.id);
      h.clock.advance(LEASE_TTL_MS + 1);
      await h.services.queue.reclaimExpired();
      await waitUntil(
        async () => {
          await executor.poke();
          const { deferred } = await executor.status();
          return deferred.includes(job.id);
        },
        { what: 'the new lease to wait for the old attempt' }
      );
      let renewals = 0;
      renewOneByOne(h.services.queue);
      h.services.queue.heartbeat = async () => {
        renewals += 1;
        throw failure();
      };

      await executor.beat();
      assert.equal(renewals, 2, 'both leases were asked for');
      const { jobs, deferred } = await executor.status();
      assert.equal(jobs[0]?.stopping, null);
      assert.deepEqual(deferred, [job.id]);
      assert.ok(isAlive(info.agentPid));
    });
  }

  it('fails a job whose state cannot be saved instead of leaving it tracked', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, {}, { maxAttempts: 1 });
    await mkdir(stateDir(h.paths), { recursive: true });
    await chmod(stateDir(h.paths), 0o500);
    const executor = h.executor();
    t.after(async () => {
      await executor.stop();
      await chmod(stateDir(h.paths), 0o700);
      await h.cleanup();
    });
    await executor.start();
    const done = await waitForState(h.services, job.id, ['failed', 'parked']);
    assert.match(done.error ?? '', /EACCES|permission/i);
    await waitUntil(
      async () => {
        const status = await executor.status();
        return status.jobs.length === 0;
      },
      { what: 'the job to be untracked' }
    );
  });

  it('runs the setup command again on a retry when it failed before', async t => {
    const h = await createExecutorHarness();
    const counter = join(h.paths.home, 'setup-runs');
    const job = await enqueueJob(
      h,
      {},
      {
        setupCommand: `echo run >> '${counter}'; [ "$(wc -l < '${counter}')" -ge 2 ]`,
        maxAttempts: 3,
      }
    );
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    assert.equal(done.attempts, 1, 'the first attempt failed in setup');
    const runs = await readFile(counter, 'utf8');
    assert.equal(runs.trim().split('\n').length, 2);
  });

  it("keeps the setup command's output out of the agent's stderr", async t => {
    const h = await createExecutorHarness();
    const counter = join(h.paths.home, 'setup-runs');
    const job = await enqueueJob(
      h,
      {},
      {
        setupCommand: `echo run >> '${counter}'; echo installing; echo resolving >&2; [ "$(wc -l < '${counter}')" -ge 2 ] || { echo 'lockfile is stale' >&2; exit 3; }`,
        maxAttempts: 3,
      }
    );
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await executor.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const files = h.paths.job(job.id);
    const setup = await readFile(files.setup, 'utf8');
    assert.match(setup, /^\[vespiary\] setup: echo run/);
    assert.match(setup, /^installing$/m);
    assert.match(setup, /^resolving$/m);
    assert.match(
      setup,
      /\[vespiary\] setup exited with code 0 after \d+\.\d s\n$/
    );
    const names = await readdir(files.dir);
    const setupArchives = names.filter(name =>
      name.startsWith(`${basename(files.setup)}.`)
    );
    assert.equal(setupArchives.length, 1);
    const failed = await readFile(
      join(files.dir, String(setupArchives[0])),
      'utf8'
    );
    assert.match(failed, /lockfile is stale/);
    assert.match(failed, /setup exited with code 3/);
    const archivedStderr = names.filter(name =>
      name.startsWith(`${basename(files.stderr)}.`)
    );
    for (const stderr of [
      files.stderr,
      ...archivedStderr.map(name => join(files.dir, name)),
    ]) {
      const text = await readFile(stderr, 'utf8').catch(() => '');
      assert.doesNotMatch(text, /\[vespiary\] setup|installing|resolving/);
    }
  });

  for (const [
    name,
    event,
    signedOut,
    provider = 'claude',
    stderr = 'git fetch origin: HTTP 403 repository access denied',
  ] of /** @type {const} */ ([
    ['only a tool failed', { type: 'system' }, false],
    [
      'its diagnostics name an invalid key and a 403',
      { type: 'system' },
      false,
      'claude',
      'Invalid API key · Fix external API key (HTTP 403 Forbidden)',
    ],
    [
      'its diagnostics quote a sign-in failure of another service',
      { type: 'system' },
      false,
      'claude',
      'The registry answered: Not logged in · Please run /login',
    ],
    [
      'its diagnostics name a refused login next to the 403 of a tool',
      { type: 'system' },
      true,
      'claude',
      'git fetch origin: HTTP 403 denied\nNot logged in · Please run /login',
    ],
    [
      'its result quotes provider wording',
      {
        type: 'result',
        is_error: true,
        result: 'The registry answered Invalid API key · Fix external API key',
      },
      false,
    ],
    [
      'the provider reports status 403 with authentication required',
      { type: 'error', message: 'HTTP 403 Forbidden: authentication required' },
      false,
    ],
    [
      'its result reports status 403 with an invalid key',
      {
        type: 'result',
        is_error: true,
        result: 'Invalid API key · Fix external API key (HTTP 403 Forbidden)',
      },
      false,
    ],
    [
      'the provider refused a model',
      { type: 'error', message: 'HTTP 403 Forbidden' },
      false,
    ],
    [
      'its result quotes another service',
      {
        type: 'result',
        is_error: true,
        result: 'The registry answered HTTP 401 Unauthorized',
      },
      false,
    ],
    [
      'the provider sent an auth error',
      { type: 'error', message: 'HTTP 401: invalid API key' },
      true,
    ],
    [
      'the provider ended on a refused key',
      {
        type: 'result',
        is_error: true,
        result: 'Invalid API key · Fix external API key',
      },
      true,
    ],
    [
      'its result quotes a sign-in failure further on',
      {
        type: 'result',
        is_error: true,
        result: 'The deploy said: Failed to authenticate. API Error: 401',
      },
      false,
    ],
    [
      'the provider refused access with a 403',
      {
        type: 'result',
        is_error: true,
        result: 'Failed to authenticate. API Error: 403 Request not allowed',
      },
      false,
    ],
    ...[
      'Failed to authenticate: OAuth session expired and could not be refreshed',
      'Failed to authenticate: OAuth token revoked. Set CLAUDE_CODE_OAUTH_TOKEN to a new token from `claude setup-token`',
      'Failed to authenticate: this login reached its time limit and cannot be renewed.',
      'Failed to authenticate: your claude.ai login expired.',
      'Login expired · Please run /login',
      'Session expired. Please run /login to sign in again.',
      'API Error: 401 Invalid bearer token',
      'Please run /login · API Error: 401 {"type":"error","error":{"type":"authentication_error"}}',
    ].map(
      result =>
        /** @type {const} */ ([
          `the provider ended on "${result}"`,
          { type: 'result', is_error: true, result },
          true,
        ])
    ),
    ...[
      'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.',
      'Your access token could not be refreshed. Please log out and sign in again.',
    ].map(
      message =>
        /** @type {const} */ ([
          `Codex reported "${message}"`,
          { type: 'turn.failed', error: { message } },
          true,
          'codex',
        ])
    ),
  ])) {
    it(`${signedOut ? 'signs the account out' : 'keeps the account'} when ${name}`, async t => {
      const h = await createExecutorHarness();
      const executor = h.executor();
      cleanupExecutors(t, h, executor);
      const account = await reviewedAccount(h.services, {
        provider,
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      const lines = join(h.paths.home, 'stream.jsonl');
      await h.services.settings.update('providers', {
        codex: {
          command: FAKE_AGENT,
          env: { FAKE_AGENT_EXIT: '1', FAKE_AGENT_LINES_FILE: lines },
        },
      });
      await writeFile(lines, `${JSON.stringify(event)}\n`);
      const job = await enqueueJob(
        h,
        {
          FAKE_AGENT_EXIT: '1',
          FAKE_AGENT_STDERR: stderr,
          FAKE_AGENT_LINES_FILE: lines,
        },
        { maxAttempts: 1, provider }
      );
      await executor.start();
      if (signedOut) {
        await waitUntil(() => h.eventsOf('job.requeued').length > 0, {
          what: 'the free retry',
        });
      } else {
        await waitForState(h.services, job.id, ['failed', 'parked']);
      }
      const done = await h.services.jobs.get(job.id);
      assert.equal(done.attempts, signedOut ? 0 : 1);
      const after = await h.services.accounts.get(account.id);
      assert.equal(after.lastError, signedOut ? 'Authentication failed' : null);
    });
  }

  for (const [name, stderr, result] of [
    [
      'its result',
      '[claude-code:unrecognized_model] model claude-opus-5-6 not found\nmodel claude-opus-5-6 not found',
      'Login expired · Please run /login',
    ],
    [
      'its diagnostics',
      '[claude-code:unrecognized_model] claude-opus-5-6\nLogin expired · Please run /login',
      '',
    ],
  ]) {
    it(`names the expired login in ${name} ahead of a complaint about the model`, async t => {
      const h = await createExecutorHarness();
      const executor = h.executor();
      cleanupExecutors(t, h, executor);
      const account = await reviewedAccount(h.services, {
        provider: 'claude',
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      const lines = join(h.paths.home, 'stream.jsonl');
      const event = { type: 'result', is_error: true, result };
      await writeFile(lines, `${JSON.stringify(event)}\n`);
      const job = await enqueueJob(
        h,
        {
          FAKE_AGENT_EXIT: '1',
          FAKE_AGENT_STDERR: stderr,
          FAKE_AGENT_LINES_FILE: lines,
        },
        { maxAttempts: 1, provider: 'claude' }
      );
      /** @type {{ error?: string, modelRejected?: boolean }[]} */
      const failures = [];
      const { queue } = h.services;
      const fail = queue.fail.bind(queue);
      queue.fail = async (id, token, failure) => {
        failures.push(failure);
        return fail(id, token, failure);
      };
      await executor.start();
      await waitUntil(() => h.eventsOf('job.requeued').length > 0, {
        what: 'the free retry',
      });
      const done = await h.services.jobs.get(job.id);
      assert.equal(done.attempts, 0);
      const after = await h.services.accounts.get(account.id);
      assert.equal(after.lastError, 'Authentication failed');
      const [failure] = failures;
      assert.match(
        failure?.error ?? '',
        /^the account is signed out: .*Login expired · Please run \/login/s
      );
      assert.doesNotMatch(failure?.error ?? '', /unrecognized_model/);
      assert.equal(failure?.modelRejected, false);
    });
  }

  for (const diagnostic of ['HTTP 401', 'HTTP 429 rate limited']) {
    it(`counts setup failures without blaming the account for ${diagnostic}`, async t => {
      const h = await createExecutorHarness();
      const executor = h.executor();
      cleanupExecutors(t, h, executor);
      const account = await reviewedAccount(h.services, {
        provider: 'claude',
        label: 'primary',
        authKind: 'api_key',
        secret: 'test',
      });
      const job = await enqueueJob(
        h,
        {},
        {
          setupCommand: `echo 'package registry ${diagnostic}' >&2; exit 1`,
          maxAttempts: 1,
        }
      );
      await executor.start();
      const done = await waitForState(h.services, job.id, ['failed', 'parked']);
      assert.equal(done.attempts, 1);
      const after = await h.services.accounts.get(account.id);
      assert.equal(after.lastError, null);
    });
  }

  it('names what the setup command printed when it fails', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(
      h,
      {},
      { setupCommand: "echo 'lockfile is stale' >&2; exit 3", maxAttempts: 1 }
    );
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await executor.start();
    const done = await waitForState(h.services, job.id, ['failed', 'parked']);
    assert.match(
      done.error ?? '',
      /setup command failed \(3\): lockfile is stale$/
    );
  });

  it('records usage once when a restart finishes the job again', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(h, {});
    const queue = h.services.queue;
    const complete = queue.complete.bind(queue);
    const first = h.executor({ retryMs: 1000 });
    const second = h.executor();
    let blocked = true;
    let attempted = false;
    queue.complete = async (id, token, result) => {
      if (blocked) {
        attempted = true;
        throw unavailable('primary unreachable');
      }
      return complete(id, token, result);
    };
    cleanupExecutors(t, h, first, second);
    await first.start();
    await waitUntil(async () => attempted, {
      what: 'the first attempt to record the result',
    });
    await first.stop();
    const kept = await pathExists(stateFile(h.paths, job.id));
    assert.ok(kept, 'an unsettled job stays on disk for the next start');

    blocked = false;
    await second.start();
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'failed',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded', done.error ?? '');
    const usage = await h.services.usage.summary({ jobId: job.id });
    assert.equal(usage[0]?.inputTokens, 1500, 'usage is counted once');
  });

  it('cleans up an orphan with missing start times and a reused recorded pid', async t => {
    const h = await createExecutorHarness();
    const file = join(h.paths.home, 'agent.pid');
    const job = await enqueueJob(
      h,
      { FAKE_AGENT_PIDFILE: file, FAKE_AGENT_SLEEP_MS: '20000' },
      { maxAttempts: 1 }
    );
    const executor = h.executor();
    const unrelated = spawn(
      process.execPath,
      ['-e', 'setTimeout(()=>{},30000)'],
      { detached: true, stdio: 'ignore', env: {} }
    );
    t.after(async () => {
      unrelated.kill();
      await executor.stop();
      await h.cleanup();
    });
    await executor.start();
    const info = await agentOf(h, job.id);
    await waitUntil(() => pathExists(file), { what: 'agent startup' });
    const pid = await readFile(file, 'utf8');
    await writeFile(
      h.paths.job(job.id).pidfile,
      JSON.stringify({
        ...info,
        startTime: null,
        agentPid: unrelated.pid,
        agentStartTime: null,
      })
    );
    process.kill(info.pid, 'SIGKILL');
    await waitForState(h.services, job.id, ['failed', 'parked']);
    await waitUntil(async () => !isAlive(Number(pid)), {
      what: 'orphan cleanup',
    });
    assert.ok(unrelated.pid && isAlive(unrelated.pid));
  });

  it('stops the agent a dead wrapper left running', async t => {
    const h = await createExecutorHarness();
    const job = await enqueueJob(
      h,
      { FAKE_AGENT_SLEEP_MS: '20000' },
      { maxAttempts: 1 }
    );
    const executor = h.executor();
    cleanupExecutors(t, h, executor);
    await executor.start();
    await waitForState(h.services, job.id, ['running']);
    const info = await agentOf(h, job.id);
    process.kill(info.pid, 'SIGKILL');
    await waitUntil(async () => !isAlive(info.agentPid), {
      what: 'the agent to be stopped',
    });
    const done = await waitForState(h.services, job.id, ['failed', 'parked']);
    assert.match(done.error ?? '', /ended without a result/);
    assert.equal(done.failureKind, 'process');
    const again = await h.services.queue.retry(job.id, { by: 'test' });
    assert.equal(again.failureKind, undefined);
  });
});
