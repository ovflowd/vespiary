import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { describeExit } from '../../../executor/wrapper-usage.mjs';
import { control } from '../control.mjs';
import { fixLineage } from '../fix-lineage.mjs';
import { lanes } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import {
  failedAttempts,
  nextTarget,
  reviewTarget,
  writers,
} from '../repair-policy.mjs';
import { requeue } from '../retry.mjs';
import { activateGrant, lab } from './queue-lab.mjs';
import { workers } from './repair-lab.mjs';

/** @import {Lab} from './queue-lab.mjs' */
/** @import {Entry} from '../types.d.ts' */

const checks = [['npm', 'test']];
const standing = /** @type {const} */ ({
  approvalMode: 'standing',
  autoLandAfterRepair: true,
});

/** Run the queue until the entry lands or has nothing left to do.
 * @param {Lab} repo - Checkout
 * @param {string} id - Queue entry
 * @param {string[][]} [answers] - Repair replies
 * @returns {Promise<Entry>} Where the entry stands */
async function settle(repo, id, answers = []) {
  for (let pass = 0; pass < 30; pass++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve(async job => {
      if (job.title.startsWith('Lightweight review')) {
        return 'APPROVED';
      }
      return job.metadata.hunkOnly
        ? JSON.stringify(answers.shift() ?? [])
        : undefined;
    });
  }
  const [{ entries }] = await lanes(repo.ctx);
  const entry = /** @type {Entry[]} */ (entries).find(e => e.id === id);
  assert.ok(entry);
  return entry;
}

// The lab's jobs run on Codex.
const written = 'gpt-5.4';
const other = 'gpt-5.4-mini';

for (const [
  scenario,
  writtenBy,
  reviewedBy,
  policy,
  lands,
] of /** @type {const} */ ([
  ['another model reviewed it', written, other, {}, true],
  ['the writer reviewed it', written, written, {}, false],
  ['usage names no writer', '', other, {}, false],
  ['usage names no reviewer', written, '', {}, false],
  [
    'repairs need a decision',
    written,
    other,
    { autoLandAfterRepair: false },
    false,
  ],
  ['the project has no checks', written, other, { checks: [] }, false],
])) {
  for (const approvalMode of ['standing', 'automatic']) {
    it(`lands a queue fix with ${approvalMode} approval only when allowed: ${scenario}`, async () => {
      await using t = await createTestServices();
      const repo = await lab(t, {
        ...standing,
        approvalMode,
        checks,
        ...policy,
      });
      const start = await repo.commit('start', { 'one.mjs': 'one\n' });
      await repo.publish('HEAD');
      await activateGrant(repo);
      await repo.commit('fix', { 'two.mjs': 'two\n' });
      const item = await repo.submit(start, undefined, {
        mergeFix: 'j_failed',
        ...(writtenBy && { writtenBy }),
      });
      await repo.review(item, 'APPROVED', reviewedBy || undefined);
      const entry = await settle(repo, item.id);
      assert.equal(
        entry.mergeFix === 'independent',
        reviewedBy === other && writtenBy === written
      );
      assert.equal(
        entry.state === 'landed',
        lands,
        entry.reason ?? entry.state
      );
    });
  }
}

it('keeps rounds and reviews of a queue fix in its lineage', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const enqueue = (/** @type {object} */ input) =>
    repo.queue.enqueue(
      { project: repo.p.id, title: 'work', prompt: 'edit', ...input },
      { by: 'owner' }
    );
  const fix = await enqueue({ metadata: { mergeFix: 'j_failed' } });
  const round = await enqueue({ parentId: fix.id });
  const review = await enqueue({
    parentId: round.id,
    kind: 'review',
    mode: 'ro',
  });
  assert.equal(round.metadata.mergeFix, 'j_failed');
  assert.equal(review.metadata.mergeFix, 'j_failed');
});

it('never spends a call on a writer that nobody could review', () => {
  const repair = {
    policy: '',
    stage: '',
    report: { files: [], intent: '', hunks: [] },
    attempts: [],
    models: [
      'ollama:qwen3:8b',
      'opencode:local/x',
      'copilot:gpt-5.4',
      'grok:grok-4',
      'claude:sonnet',
      'codex:gpt-5.4',
    ],
  };
  assert.deepEqual(writers(repair), ['claude:sonnet', 'codex:gpt-5.4']);
  assert.deepEqual(writers({ ...repair, models: ['claude:sonnet'] }), []);
});

it('moves on from a writer and a reviewer that usage cannot confirm', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {
    ...standing,
    checks,
    // The lab reports Sonnet for Opus, so neither of its answers counts.
    repairModels: ['claude:opus', 'ollama:qwen3:8b', 'codex', 'claude:sonnet'],
  });
  const start = await repo.commit('start', { 'one.mjs': 'one\n' });
  await repo.publish('HEAD');
  await control(
    repo.ctx,
    { action: 'grant', id: repo.p.id },
    'person:operator',
    true
  );
  await repo.commit('work', { 'one.mjs': 'work\n' });
  const item = await repo.submit(start);
  await repo.review(item);
  await repo.work('switch', '-qC', 'target', start);
  await repo.commit('target', { 'one.mjs': 'target\n' });
  await repo.publish('HEAD');
  const answer = ['target\nwork\n'];
  const entry = await settle(repo, item.id, [answer, answer]);
  assert.equal(entry.state, 'landed', entry.reason);
  const jobs = await workers(repo);
  /** @param {string} kind - Title start
   * @returns {unknown[]} Models in the order they ran */
  const targets = kind =>
    jobs
      .filter(job => job.title.startsWith(kind))
      .toSorted((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map(job => job.metadata.target);
  assert.deepEqual(targets('Conflict repair'), ['claude:opus', 'codex']);
  assert.deepEqual(targets('Lightweight review'), [
    'claude:opus',
    'claude:sonnet',
  ]);
});

it('counts failed repair attempts across rebuilds on a moved target', () => {
  const attempt = { target: 'a', id: '', tokens: 0, duration: 0 };
  const repair = {
    policy: '',
    stage: '',
    models: ['a', 'b', 'c'],
    report: { files: [], intent: '', hunks: [] },
    attempts: ['invalid', 'rejected', 'accepted', 'unavailable'].map(
      status => ({
        ...attempt,
        status,
      })
    ),
    spent: 1,
  };
  assert.equal(failedAttempts(repair), 3);
  const policy = /** @type {Parameters<typeof requeue>[1]} */ (
    /** @type {unknown} */ ({ requeueOnMovedBase: true, maxRetries: 1 })
  );
  const lane = /** @type {Parameters<typeof requeue>[0]['lane']} */ (
    /** @type {unknown} */ ({
      entries: [
        { id: 'j', state: 'checking', priority: 0, depends: [], repair },
      ],
    })
  );
  const work = /** @type {Parameters<typeof requeue>[0]} */ (
    /** @type {unknown} */ ({ lane, entry: lane.entries[0] })
  );
  requeue(work, policy, 0);
  assert.equal(lane.entries[0].repairSpent, 3);
  assert.equal(nextTarget({ ...repair, attempts: [], spent: 3 }, 3), undefined);
});

it('leaves a fix that was run again to a person', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...standing, checks });
  const start = await repo.commit('start', { 'one.mjs': 'one\n' });
  await repo.publish('HEAD');
  await control(
    repo.ctx,
    { action: 'grant', id: repo.p.id },
    'person:operator',
    true
  );
  const original = await repo.submit(start);
  await repo.commit('first fix', { 'two.mjs': 'first fix\n' });
  const first = await repo.submit(start, original.id, {
    mergeFix: original.id,
    writtenBy: written,
  });
  await repo.commit('rerun', { 'three.mjs': 'x\n' });
  const again = await repo.submit(start, original.id, {
    rerunOf: first.id,
    writtenBy: other,
  });
  // The model of the first fix reviews what it wrote.
  await repo.review(again, 'APPROVED', written);
  const entry = await settle(repo, again.id);
  assert.equal(entry.mergeFix, 'unconfirmed');
  assert.notEqual(entry.state, 'landed', entry.reason);
});

/** @param {object} fields - What differs
 * @returns {Parameters<typeof fixLineage>[1]} A Codex job */
const codexJob = fields =>
  /** @type {Parameters<typeof fixLineage>[1]} */ (
    /** @type {unknown} */ ({ id: 'j', provider: 'codex', ...fields })
  );

for (const [scenario, change, expected] of /** @type {const} */ ([
  ['one run', {}, 'independent'],
  ['two runs', { mergeRuns: 2 }, 'unconfirmed'],
  ['no counted run', { mergeRuns: undefined }, 'unconfirmed'],
  ['a retry', { retryOf: 'j_before' }, 'unconfirmed'],
  [
    'a helper that is the reviewer',
    { reportedModels: [written, other] },
    'unconfirmed',
  ],
  ['an unknown helper', { reportedModels: [written, 'x'] }, 'unconfirmed'],
  ['unnamed usage', { reportedModels: undefined }, 'unconfirmed'],
  ['a model nobody selected', { selected: 'gpt-5.4-mini' }, 'unconfirmed'],
])) {
  it(`confirms the writers of a queue fix: ${scenario}`, async () => {
    const { selected, ...metadata } = /** @type {Record<string,unknown>} */ (
      change
    );
    const work = codexJob({
      model: selected,
      metadata: {
        mergeFix: 'j_failed',
        mergeRuns: 1,
        reportedModel: written,
        reportedModels: [written],
        ...metadata,
      },
    });
    const review = codexJob({ metadata: { reportedModel: other } });
    const found = await fixLineage(async () => work, work, review);
    assert.equal(found, expected);
  });
}

it('counts every run of a queue fix, whether it spends an attempt or not', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, {});
  const queued = await repo.queue.enqueue(
    {
      project: repo.p.id,
      title: 'fix',
      prompt: 'edit',
      metadata: { mergeFix: 'j_failed', mergeRuns: -5 },
    },
    { by: 'owner' }
  );
  const first = await repo.queue.lease({ nodeId: 'node' });
  assert.equal(first?.metadata.mergeRuns, 1);
  await repo.queue.fail(queued.id, first.leaseToken, {
    error: 'stopped',
    retryable: false,
  });
  await repo.queue.retry(queued.id, { by: 'owner' });
  const again = await repo.queue.lease({ nodeId: 'node' });
  assert.equal(again?.metadata.mergeRuns, 2);
});

/** @param {string|undefined} model - Selection of the job
 * @param {string[]} used - Models in its usage
 * @returns {ReturnType<typeof describeExit>} Status of a Claude run */
const claudeRun = (model, used) =>
  describeExit(
    /** @type {Parameters<typeof describeExit>[0]} */ (
      /** @type {unknown} */ ({
        spec: {
          attempt: 1,
          parser: 'claude',
          command: 'node',
          cwd: '/',
          model,
        },
        mask: { mask: (/** @type {string} */ text) => text },
        env: {},
      })
    ),
    /** @type {Parameters<typeof describeExit>[1]} */ (
      /** @type {unknown} */ ({
        exit: { code: 0, signal: null },
        setupError: null,
        reason: 'exit',
      })
    ),
    /** @type {Parameters<typeof describeExit>[2]} */ (
      /** @type {unknown} */ ({
        usage: used.map((name, index) => ({
          model: name,
          outputTokens: index ? 40 : 9000,
        })),
        isError: false,
        lastError: null,
        sessionId: null,
      })
    )
  );

it('sets a Haiku helper aside only where another model was selected', () => {
  const used = ['claude-haiku-4-5', 'claude-sonnet-4-6'];
  for (const selected of [undefined, 'claude-haiku-4-5', 'haiku', 'opusplan']) {
    assert.equal(claudeRun(selected, used).reportedModel, null, selected);
  }
  const helped = claudeRun('sonnet', used.toReversed());
  assert.equal(helped.reportedModel, 'claude-sonnet-4-6');
  assert.deepEqual(helped.reportedModels, used.toReversed());
});

it('does not let a model of the writing run review a repair', () => {
  const repair = {
    policy: '',
    stage: '',
    report: { files: [], intent: '', hunks: [] },
    models: ['claude:haiku', 'claude:opus'],
    attempts: [
      {
        target: 'claude:sonnet',
        effective: 'claude:sonnet',
        reported: 'claude-sonnet-4-6',
        models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
        id: 'worker',
        status: 'proposed',
        tokens: 1,
        duration: 1,
      },
    ],
  };
  assert.equal(reviewTarget(repair), 'claude:opus');
});
