/** @import { Project, Job } from '#services/models.d.ts' */
/** @import { QueueJobLinks, QueueEvidence } from './types.d.ts' */
/** @import { Entry } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { unavailable } from '#core/errors.mjs';
import { createTestServices } from '#test/services.mjs';

import { incidents } from '../alerts.mjs';
import { control } from '../control.mjs';
import { validateIntegration } from '../evidence.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { prepare } from '../train.mjs';
import { entriesOf, lab, settle, subjects, submitAll } from './queue-lab.mjs';
import { addFile, setup } from './train-fixture.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lane } from '../merge.mjs' */

/**
 * @param {TestServices} t - Diverged target fixture
 * @returns {Promise<{ base: string; original: string; p: Project; add: (commit?: string, branch?: string, baseCommit?: string | null, { parentId, depends }?: QueueJobLinks) => Promise<string>; finish: (resultSummary: string, metadata: QueueEvidence) => Promise<Job>; step: (id?: string) => Promise<Entry>; ctx: ModuleContext; input: { project: string; title: string; prompt: string; }; actor: { by: string; }; source: string; run: (...args: string[]) => Promise<string>; head: string; moved: string; }>}
 */
async function diverged(t) {
  const repo = await setup(t);
  const tree = await repo.run('rev-parse', `${repo.base}^{tree}`);
  const base = await repo.run(
    'commit-tree',
    tree,
    '-p',
    repo.base,
    '-m',
    'external'
  );
  await repo.run('branch', '-f', 'main', base);
  return { ...repo, base, original: repo.base };
}

it('backs off checkout mismatches independently of candidate retries', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base } = await diverged(t);
  await add();
  for (let i = 0; i < 2; i++) {
    const active = await step();
    assert.equal(active.state, 'rebasing');
    const job = await t.services.jobs.get(String(active.integration));
    assert.equal(job.baseRef, base);
    await finish(
      'BLOCKER: The checkout is at 79f4cae3, not the requested base 8890036d',
      { baseCommit: base }
    );
    const retry = await step();
    assert.equal(retry.state, 'waiting');
    assert.equal(retry.retries ?? 0, 0);
    t.clock.advance(150000);
  }
  await step();
  await finish(
    'BLOCKER: The checkout is at 1cb58dda, not the requested 0a93ba92',
    { baseCommit: base }
  );
  const failed = await step();
  assert.equal(failed.state, 'failed');
  assert.equal(failed.rebases, undefined);
});
it('retries a transient login failure silently', async () => {
  await using t = await createTestServices();
  const { add, step, finish, base } = await diverged(t);
  await add();
  await step();
  await finish('gh could not refresh the login on laptop', {
    baseCommit: base,
  });
  const retry = await step();
  assert.equal(retry.state, 'waiting');
  t.clock.advance(60000);
  const active = await step();
  assert.equal(active.state, 'rebasing');
  assert.equal(
    t.eventsOf('alert').some(e => e.data.level === 'warn'),
    false
  );
});
it('retries when the Git host is away for a moment', async () => {
  await using t = await createTestServices();
  const { add, step } = await diverged(t);
  await add();
  const { git } = t.services;
  const { getMapping } = git;
  git.getMapping = async () => {
    throw unavailable('api.github.com did not answer');
  };
  const retry = await step();
  assert.equal(retry.state, 'waiting', retry.reason);
  assert.match(String(retry.reason), /did not answer/);
  git.getMapping = getMapping;
  t.clock.advance(60000);
  const active = await step();
  assert.equal(active.state, 'rebasing', active.reason);
});
it('prepares a follower again only after a failure that can pass', async () => {
  await using t = await createTestServices();
  const { add, ctx, p, head } = await setup(t);
  await add();
  const lane = await readLane(ctx, p);
  const parent = { ...lane.entries[0], candidate: head };
  await using cleanup = new AsyncDisposableStack();
  for (const [error, deferred] of /** @type {const} */ ([
    // Only the type says that another try can work.
    [unavailable('the git login changed, retry'), undefined],
    [new Error('Conflicts with main'), head],
  ])) {
    t.services.jobs.get = async () => {
      throw error;
    };
    const entry = structuredClone(lane.entries[0]);
    const ready = await prepare(ctx, p, { lane, entry, cleanup }, parent);
    assert.equal(ready, false);
    assert.equal(entry.deferred, deferred);
  }
});

it('raises one account incident after three attempts and clears it on removal', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base, moved, run } = await diverged(t);
  const first = await add();
  await run('branch', 'other', moved);
  const second = await add(moved, 'other');
  for (const id of [first, second]) {
    await step(id);
    for (const delay of [60000, 120000, 0]) {
      await finish('gh could not refresh the login on laptop, check the CLI', {
        baseCommit: base,
      });
      const result = await step(id);
      if (!delay) {
        assert.equal(result.state, 'failed');
        break;
      }
      assert.equal(result.retryAt, t.clock.now() + delay);
      const waiting = await step(id);
      assert.equal(waiting.state, 'waiting');
      t.clock.advance(delay);
      await step(id);
    }
  }
  const alerts = t.eventsOf('alert').filter(e => e.data.level === 'warn');
  assert.deepEqual(
    alerts.map(e => e.data.alertTitle),
    ['Re-authorize GitHub on laptop']
  );
  await control(ctx, { action: 'remove', id: first }, 'owner', true);
  assert.ok(!t.eventsOf('alert').some(e => e.data.resolves === 'merge.login'));
  await control(ctx, { action: 'remove', id: second }, 'owner', true);
  assert.ok(t.eventsOf('alert').some(e => e.data.resolves === 'merge.login'));
});

it('keeps genuine conflicts actionable once across manual retries', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base } = await diverged(t);
  await add();
  const first = await step();
  for (let i = 0; i < 2; i++) {
    if (i) {
      await control(ctx, { action: 'retry', id: first.id }, 'owner', true);
      await step();
    }
    await finish('BLOCKER: conflict requires an owner', { baseCommit: base });
    const failed = await step();
    assert.equal(failed.state, 'failed');
  }
  const alerts = t
    .eventsOf('alert')
    .filter(e => e.data.kind === 'merge.failure');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].data.cta, 'Open job');
  await control(ctx, { action: 'remove', id: first.id }, 'owner', true);
  assert.ok(t.eventsOf('alert').some(e => e.data.resolves === 'merge.failure'));
});

it('warns again when a retried failure needs reconciliation', async () => {
  await using t = await createTestServices();
  const { ctx, add, step, finish, base } = await diverged(t);
  const id = await add();
  await step();
  await finish('BLOCKER: conflict', { baseCommit: base });
  await step();
  await control(ctx, { action: 'retry', id }, 'owner', true);
  const entry = await step();
  const lane = {
    name: 'demo',
    key: 'key',
    terms: 't',
    project: 'demo',
    base: 'main',
    paused: false,
    entries: [entry],
  };
  const next = structuredClone(lane);
  next.entries[0].state = 'unknown: verify';
  await incidents(ctx, lane, next);
  const warnings = t
    .eventsOf('alert')
    .filter(e => e.data.kind === 'merge.failure');
  assert.equal(warnings.length, 2);
  assert.match(String(warnings[1].data.text), /unknown: verify/);
});

it('ends queue alerts once the work moves on, and raises a new failure', async () => {
  await using t = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ services: t.services })
  );
  /** @type {Lane} */
  let lane = {
    name: 'demo',
    key: 'key',
    terms: 't',
    project: 'demo',
    base: 'main',
    paused: false,
    entries: [
      {
        id: 'work',
        head: 'a'.repeat(40),
        reviewedAt: 0,
        review: 'review',
        priority: 0,
        depends: [],
        state: 'rebasing',
      },
    ],
  };
  /** @param {string} state - The entry's next state
   * @returns {Promise<unknown[]>} The kinds and what they end */
  const move = async state => {
    const before = t.eventsOf('alert').length;
    const next = structuredClone(lane);
    next.entries[0].state = state;
    next.entries[0].reason = state === 'failed' ? 'conflict' : undefined;
    await incidents(ctx, lane, next);
    lane = next;
    return t
      .eventsOf('alert')
      .slice(before)
      .map(({ data }) => data.resolves ?? data.kind);
  };
  for (const [state, expected] of /** @type {const} */ ([
    ['failed', ['merge.failure']],
    ['waiting', []],
    ['needs decision', ['merge.failure']],
    ['failed', ['merge.failure']],
    ['removed', ['merge.failure']],
  ])) {
    const raised = await move(state);
    assert.deepEqual(raised, expected, state);
  }
});

it('raises a failure again once nobody sees the last alert any more', async () => {
  await using t = await createTestServices();
  const { eventsLog } = t.services;
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ services: t.services })
  );
  const entry = {
    id: 'work',
    head: 'a'.repeat(40),
    reviewedAt: 0,
    review: 'review',
    priority: 0,
    depends: [],
    state: 'rebasing',
  };
  const login = { credentials: 3, account: 'laptop' };
  /** @type {Lane} */
  let lane = {
    name: 'demo',
    key: 'key',
    terms: 't',
    project: 'demo',
    base: 'main',
    paused: false,
    entries: [entry, { ...entry, id: 'other', ...login }],
  };
  /** @param {string} state - Next state of both entries */
  const move = async state => {
    const next = structuredClone(lane);
    for (const e of next.entries) {
      Object.assign(e, { state, reason: 'conflict' });
    }
    await incidents(ctx, lane, next);
    lane = next;
  };
  /** Retries both, which fail for the same reason.
   * @returns {Promise<unknown[]>} The kinds that ask for action afterwards */
  const fail = async () => {
    await move('waiting');
    await move('failed');
    const open = await eventsLog.recent({ alerts: 'open' });
    return open.map(e => e.data.kind).toSorted();
  };
  const both = ['merge.failure', 'merge.login'];
  const first = await fail();
  assert.deepEqual(first, both);
  const seen = await fail();
  assert.deepEqual(seen, both, 'one alert is enough while it asks');
  const open = await eventsLog.recent({ alerts: 'open' });
  await eventsLog.dismissAlerts(open.map(e => e.id));
  const dismissed = await fail();
  assert.deepEqual(dismissed, both);
  t.clock.advance(86_400_000);
  const stale = await fail();
  assert.deepEqual(stale, [both[0], both[0], both[1], both[1]]);
});

it('rebuilds after repeated target advances without a time limit', async () => {
  await using t = await createTestServices();
  await t.services.settings.update('mergeQueue', { maxRetries: 6 });
  const { add, step, finish, base, original, run } = await diverged(t);
  await add();
  let tip = base;
  const tree = await run('rev-parse', `${base}^{tree}`);
  for (let i = 0; i < 5; i++) {
    const current = await step();
    assert.equal(current.base, tip);
    assert.match(String(current.history?.at(-1)), /No overlapping files/);
    const moved = await run('commit-tree', tree, '-p', tip, '-m', String(i));
    await run('branch', '-f', 'main', moved);
    await finish('INTEGRATED', { baseCommit: tip });
    const next = await step();
    assert.equal(next.state, 'waiting');
    assert.equal(next.rebases, i + 1);
    assert.equal(next.retryAt, t.clock.now() + 5000 * 2 ** i);
    assert.equal(next.retries, undefined);
    t.clock.advance(5000 * 2 ** i);
    tip = moved;
  }
  t.clock.advance(1800000);
  const retry = await step();
  assert.equal(retry.state, 'rebasing');
  const job = await t.services.jobs.get(String(retry.integration));
  assert.equal(job.metadata.deterministic, true);
  assert.equal(job.metadata.reviewedBase, original);
  for (const boundary of [undefined, tip]) {
    job.metadata.reviewedBase = boundary;
    for (const method of ['squash', 'rebase', 'keep']) {
      assert.throws(
        () => validateIntegration(job, retry, 'source', method),
        /mismatched reviewed range/
      );
    }
  }
});

it('charges only external movement against the target retry limit', async () => {
  await using t = await createTestServices();
  await t.services.settings.update('mergeQueue', { maxRetries: 0 });
  const { add, step, run, moved } = await setup(t);
  await add();
  const candidate = await step();
  assert.equal(candidate.direct, true);
  await run('branch', '-f', 'main', moved);
  const failed = await step();
  assert.equal(failed.state, 'failed');
  assert.match(String(failed.reason), /outside the queue/);
});

for (const scenario of ['verified range', 'old widened range']) {
  it(`survives an unreachable remote during the sweep (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t);
    const { add, step, base, ctx, p, run } = repo;
    const bin = join(t.paths.home, 'bin');
    const outage = join(bin, 'outage');
    await mkdir(bin);
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
if [ -e '${outage}' ] && [ "$1 $2" = 'ls-remote --heads' ]; then
  echo 'fatal: Could not resolve host' >&2
  exit 128
fi
PATH='${process.env.PATH}' exec git "$@"
`,
      { mode: 0o755 }
    );
    ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    const a = await addFile(repo, base, 'a');
    const c = await addFile(repo, a, 'c');
    const parentId = await add(a, 'a');
    const id = await add(c, 'c', a, { parentId });
    await step(id);
    const ready = await step(id);
    assert.equal(ready.state, 'needs decision', ready.reason);
    assert.equal(ready.reviewedBase, base);
    await control(
      ctx,
      { action: 'approve', id, candidate: c, expected: base },
      'person:operator',
      true
    );
    const lane = await readLane(ctx, p);
    if (scenario !== 'verified range') {
      const saved = structuredClone(lane);
      delete saved.entries.find(e => e.id === id)?.range;
      await saveLane(ctx, lane, saved);
    }
    await writeFile(outage, '');
    let entry = await step(id);
    if (scenario !== 'verified range') {
      assert.equal(entry.state, 'waiting', entry.reason);
      assert.equal(entry.reviewedBase, undefined);
      assert.equal(entry.integration, undefined);
      await rm(outage);
      t.clock.advance(60000);
      entry = await step(id);
      assert.equal(entry.state, 'checking', entry.reason);
      assert.equal(entry.reviewedBase, base);
      return;
    }
    entry = await step(id);
    assert.equal(entry.state, 'landed', entry.reason);
    const main = await run('rev-parse', 'main');
    assert.equal(main, c);
  });
}

it('keeps an entry behind other work after repeated target moves', async () => {
  await using t = await createTestServices();
  const { ctx, p, add, step, finish, base, moved, run } = await diverged(t);
  await t.services.settings.update('mergeQueue', { preparationConcurrency: 1 });
  const first = await add();
  await control(
    ctx,
    { action: 'priority', id: first, priority: 5 },
    'owner',
    true
  );
  await run('branch', 'other', moved);
  const second = await add(moved, 'other');
  const tree = await run('rev-parse', `${base}^{tree}`);
  let tip = base;
  for (const name of ['one', 'two']) {
    await step(first);
    const next = await run('commit-tree', tree, '-p', tip, '-m', name);
    await run('branch', '-f', 'main', next);
    await finish('INTEGRATED', { baseCommit: tip });
    const waiting = await step(first);
    assert.equal(waiting.state, 'waiting', waiting.reason);
    t.clock.advance(name === 'one' ? 5000 : 0);
    tip = next;
  }
  const head = await run('commit-tree', tree, '-p', base, '-m', 'third');
  await run('branch', 'third', head);
  const third = await add(head, 'third');
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(e => e.id),
    [second, first, third]
  );
  const active = await step(second);
  assert.equal(active.state, 'rebasing');
});

for (const priority of [0, 2]) {
  it(`keeps an expired retry ahead of new work at priority ${priority}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      batchSize: 1,
      preparationConcurrency: 2,
      checks: [['npm', 'test']],
    });
    const { ctx, p, run, serve, work } = repo;
    const { a, b } = await submitAll(repo, ['a', 'b']);
    await control(
      ctx,
      { action: 'priority', id: a, priority: 2 },
      'owner',
      true
    );
    await control(
      ctx,
      { action: 'priority', id: b, priority: 3 },
      'owner',
      true
    );

    for (const move of [1, 2]) {
      await settle(repo, async () => {
        const entries = await entriesOf(repo);
        return entries.get(b)?.state === 'rebasing';
      });
      await serve();
      const tip = await run('rev-parse', 'main');
      const tree = await run('rev-parse', 'main^{tree}');
      const newer = await run(
        'commit-tree',
        tree,
        '-p',
        tip,
        '-m',
        `move ${move}`
      );
      await run('branch', '-f', 'main', newer);
      await processProject(ctx, p);
      const entries = await entriesOf(repo);
      const retry = entries.get(b);
      assert.equal(retry?.rebases, move);
      assert.ok(retry?.retryAt);
      t.clock.advance(retry.retryAt - t.clock.now() + 1);
    }

    await work('fetch', '-q', 'origin');
    const { c } = await submitAll(repo, ['c']);
    await control(ctx, { action: 'priority', id: c, priority }, 'owner', true);
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return entries.get(a)?.state === 'checking';
    });
    const checking = await entriesOf(repo);
    assert.equal(checking.get(c)?.state, 'waiting');
    await settle(repo);
    const landed = await subjects(repo);
    assert.deepEqual(
      landed.filter(subject => ['a', 'b', 'c'].includes(subject)),
      ['a', 'b', 'c']
    );
  });
}
