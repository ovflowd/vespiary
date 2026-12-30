import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { VERSION } from '#core/version.mjs';
import { contributors } from '#git/contributors.mjs';
import { landingRight } from '#git/queue/approvals.mjs';
import { fromJson, toJson } from '#store/columns.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';
import { withStore } from '#test/sessions.mjs';

import { createClusterModule } from '../index.mjs';
import { createNodeToken } from './node-token.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** Metadata only the queue writes. */
const QUEUE_KEYS = [
  'accountFailover',
  'ackedAt',
  'ackedBy',
  'askedFor',
  'attemptedTargets',
  'automaticReviewFormat',
  'baseRequeues',
  'blockers',
  'cancelled',
  'checkReviewBase',
  'checks',
  'comparison',
  'cpu',
  'deterministic',
  'fallback',
  'finalCommits',
  'fixBranch',
  'fixCommit',
  'fixOf',
  'generateFrom',
  'hunkOnly',
  'keptForCommit',
  'keptOnNode',
  'lostOn',
  'mergeFix',
  'mergeHead',
  'mergeMessage',
  'mergeMethod',
  'nodeChosen',
  'ownWork',
  'parkReason',
  'providerCooldowns',
  'providerLocked',
  'queueRepair',
  'ranOn',
  'refusalRetryOf',
  'refusalTargets',
  'repairFrom',
  'repairPolicy',
  'replayChange',
  'requireSignature',
  'rerunOf',
  'retries',
  'retryOf',
  'reviewBase',
  'reviewBaseRef',
  'reviewBlocked',
  'reviewCommit',
  'reviewedBase',
  'reviewedSha',
  'runnerHold',
  'setup',
  'target',
  'targetBranch',
  'tokenId',
  'unfinished',
  'usedAccountId',
  'usedAccountLabel',
  'verdict',
  'workSubject',
];

/** What a run on a node reports, with a value it may send. */
const NODE_RESULTS = {
  accountId: 'account',
  baseCommit: 'b'.repeat(40),
  checkProblems: ['problem'],
  checkRuns: [{ index: 0 }],
  commit: 'a'.repeat(40),
  committed: true,
  commits: 2,
  diffStat: { files: 1 },
  gateChecks: 'checks',
  gateCommit: 'a'.repeat(40),
  gatePassed: true,
  gitError: null,
  landedTip: 'c'.repeat(40),
  launcher: 'direct',
  leftBehindTip: 'd'.repeat(40),
  mergeBranch: 'vespiary/work',
  mergeReport: 'merged',
  mergeSource: 'e'.repeat(64),
  model: 'some-model',
  pushSkipped: null,
  pushed: false,
  repairModel: 'some-model',
  replay: { hunks: [] },
  reportedModel: 'some-model',
  reportedModels: ['some-model'],
  repositoryIdentity: 'f'.repeat(64),
  reviewAccountId: null,
  reviewFiles: ['a.mjs'],
  sessionId: 'session',
  subjectBody: 'body',
  targetCommit: '1'.repeat(40),
  targetConflicts: ['a.mjs'],
  testsKept: false,
  testsOnlyFix: false,
  worktree: '/tmp/work',
};

/** What only a run on the primary reports. */
const PRIMARY_RESULTS = {
  pullRequest: { number: 1, state: 'merged' },
  sourceWrite: { id: 'sw_1', approvalId: 'ap_1', files: 1 },
  sourceWriteError: 'refused',
};

describe('what a completion from a node may change', () => {
  /** @type {TestDaemon} */
  let primary;
  /** @type {string} */
  let nodeToken;

  before(async () => {
    primary = await startTestDaemon({ modules: [createClusterModule()] });
    await createProject(primary.services, 'demo');
    ({ token: nodeToken } = await createNodeToken(primary, 'sat'));
    await call('/cluster/join', {
      nodeId: 'n_results',
      name: 'sat-results',
      labels: [],
      capacity: 20,
      version: VERSION,
    });
  });

  after(async () => {
    await primary.stop();
  });

  /**
   * @param {string} path - Cluster route
   * @param {unknown} body - What the node sends
   * @returns {Promise<any>} The answer
   */
  const call = async (path, body) => {
    const response = await fetch(`${primary.url}/api/v1${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${nodeToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    return answer;
  };

  /**
   * @param {string} id - Job
   * @returns {Promise<Record<string, any>>} Its stored metadata
   */
  const stored = async id => {
    const row = await withStore(primary, store =>
      store.get('SELECT metadata FROM jobs WHERE id=?', [id])
    );
    return fromJson(row?.metadata, {});
  };

  /**
   * Queues a job and leases it to the node.
   * @param {Parameters<TestDaemon['services']['queue']['enqueue']>[1]} [actor] - Who queues
   * @returns {Promise<{ id: string, leaseToken: string }>} The leased job
   */
  const leased = async (actor = { by: 'test' }) => {
    const queued = await primary.services.queue.enqueue(
      { project: 'demo', title: 'work', prompt: 'x' },
      actor
    );
    const { job } = await call('/cluster/lease', {});
    assert.equal(job.id, queued.id);
    await call('/cluster/running', {
      jobId: job.id,
      leaseToken: job.leaseToken,
    });
    return { id: job.id, leaseToken: job.leaseToken };
  };

  /**
   * @param {{ id: string, leaseToken: string }} job - Leased job
   * @param {Record<string, unknown>} metadata - What the node reports
   * @returns {Promise<any>} The completed job
   */
  const complete = ({ id, leaseToken }, metadata) =>
    call('/cluster/complete', {
      jobId: id,
      leaseToken,
      exitCode: 0,
      metadata,
    });

  for (const [what, value] of [
    ['replace', 'forged'],
    ['clear', null],
  ]) {
    it(`cannot ${what} what the queue keeps on a job`, async () => {
      const job = await leased();
      const kept = Object.fromEntries(
        QUEUE_KEYS.map(key => [key, `kept ${key}`])
      );
      await withStore(primary, store =>
        store.run('UPDATE jobs SET metadata=? WHERE id=?', [
          toJson(kept),
          job.id,
        ])
      );

      await complete(
        job,
        Object.fromEntries(QUEUE_KEYS.map(key => [key, value]))
      );

      const result = await stored(job.id);
      for (const key of QUEUE_KEYS) {
        assert.equal(result[key], `kept ${key}`, key);
      }
    });
  }

  it('cannot add what the queue keeps, or any other key', async () => {
    const job = await leased();
    const earlier = await stored(job.id);
    const keys = [...QUEUE_KEYS, 'anythingElse'];

    await complete(job, Object.fromEntries(keys.map(key => [key, 'forged'])));

    const result = await stored(job.id);
    for (const key of keys) {
      assert.deepEqual(result[key], earlier[key], key);
    }
  });

  it('leaves no token to a job cancelled while its token was made', async t => {
    const { queue, tokens } = primary.services;
    const queued = await queue.enqueue(
      { project: 'demo', title: 'gone', prompt: 'x' },
      { by: 'test' }
    );
    const create = tokens.create;
    let made = '';
    t.mock.method(
      tokens,
      'create',
      /** @param {Parameters<typeof create>[0]} input - Token to make
       * @returns {ReturnType<typeof create>} The token */
      async input => {
        // The cancel finds no token yet, so the lease has to end this one.
        await queue.cancel(queued.id, { by: 'test' });
        const agent = await create(input);
        made = agent.token;
        return agent;
      }
    );

    await assert.rejects(call('/cluster/lease', {}), /lease lost/);

    assert.ok(made);
    const found = await tokens.verify(made);
    assert.equal(found, null);
  });

  it('keeps every result of a run, but none that only the primary makes', async () => {
    const job = await leased();
    // A node names the branch of its job, or none.
    const reported = { ...NODE_RESULTS, mergeBranch: `vespiary/${job.id}` };

    await complete(job, { ...reported, ...PRIMARY_RESULTS });

    const result = await stored(job.id);
    for (const [key, value] of Object.entries(reported)) {
      assert.deepEqual(result[key], value, key);
    }
    for (const key of Object.keys(PRIMARY_RESULTS)) {
      assert.equal(result[key], undefined, key);
    }
  });

  it("records only the job's own branch names from a node", async () => {
    const job = await leased();
    const ref = { jobId: job.id, leaseToken: job.leaseToken };
    const branchOf = async () => {
      const { branch } = await primary.services.jobs.get(job.id);
      return branch;
    };

    for (const branch of ['release/next', 'vespiary/j_elsewhere']) {
      await call('/cluster/running', { ...ref, branch });
      const other = await branchOf();
      assert.equal(other, null);
    }

    await call('/cluster/running', { ...ref, branch: `vespiary-${job.id}` });
    await complete(job, { pushed: true, mergeBranch: 'release/next' });

    const own = await branchOf();
    assert.equal(own, `vespiary-${job.id}`);
    const result = await stored(job.id);
    assert.equal(result.mergeBranch, undefined);
  });

  it('keeps what a run on the primary reports', async () => {
    const job = await leased();

    await primary.services.queue.complete(job.id, job.leaseToken, {
      metadata: PRIMARY_RESULTS,
    });

    const result = await stored(job.id);
    for (const [key, value] of Object.entries(PRIMARY_RESULTS)) {
      assert.deepEqual(result[key], value, key);
    }
  });

  it('cannot let somebody approve the landing of their own work', async () => {
    const { services, daemon } = primary;
    await services.settings.update('landing', { countOwnApprovals: false });
    const [ada, ben] = await Promise.all(
      ['Ada', 'Ben'].map(async name => {
        const { id } = await services.people.create({
          name,
          roles: ['owner'],
        });
        await services.webSessions.addCredential({
          id: `key-${id}`,
          userLabel: `L-${name}`,
          personId: id,
          publicKey: Buffer.from('key'),
        });
        return id;
      })
    );
    const job = await leased({ by: 'token:orchestrator', askedFor: ada });
    const lane = { project: 'demo', name: 'demo', entries: [] };
    const deps = { ...daemon.ctx, services };
    const rights = async () => {
      const people = await contributors(deps, lane, { id: job.id });
      const entry = {
        id: job.id,
        author: 'token:orchestrator',
        requester: 'merge-queue',
        people,
      };
      return Promise.all(
        [ada, ben].map(person =>
          landingRight(deps, lane, entry, `person:${person}`)
        )
      );
    };
    const earlier = await rights();

    await complete(job, {
      askedFor: ben,
      tokenId: null,
      commit: 'a'.repeat(40),
    });

    const result = await rights();
    assert.deepEqual(result, earlier);
    assert.notDeepEqual(result[0], result[1]);
  });
});
