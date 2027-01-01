import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { STALE_AFTER_MS } from '#cluster/constants.mjs';
import { getProvider } from '#providers/registry.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { generateSshKey, keyTools } from '../../keys.mjs';
import { control } from '../control.mjs';
import { leased, leaseKey } from '../lease.mjs';
import { readLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import { addFile, patches, setup } from './train-fixture.mjs';

/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Entry } from '../types.d.ts' */
/** @import { Job } from '#services/types.d.ts' */

it('keeps absent patches eligible for integration', async () => {
  for (const scenario of ['whitespace', 'revert', 'ancestor revert']) {
    await using t = await createTestServices();
    const { add, step, reviewed, copy, different, base, run } =
      await patches(t);
    await add(reviewed);
    let tip = different;
    if (scenario !== 'whitespace') {
      const tree = await run('rev-parse', `${base}^{tree}`);
      const parent = scenario === 'revert' ? copy : reviewed;
      tip = await run('commit-tree', tree, '-p', parent, '-m', 'revert');
    }
    await run('branch', '-f', 'main', tip);
    const active = await step();
    assert.equal(active.state, 'rebasing', scenario);
  }
});

/** Keep the first entry at the head of its branch, where work is built on it:
 * a standing approval that waits for required checks.
 * @param {Awaited<ReturnType<typeof setup>>['ctx']} ctx - Leader
 * @param {Awaited<ReturnType<typeof setup>>['p']} p - Project */
const holdFirst = async (ctx, p) => {
  await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
  ctx.requiredChecks = async () => async () => false;
};

/** An entry whose integration runs Git hooks.
 * @param {TestServices} t - Fixture
 * @returns {Promise<{ step: (id?: string) => Promise<Entry>; integration: Job; refuse: (node: string, offer: { noGitHooks?: boolean; unavailable?: Record<string, string>; }) => Promise<void>; }>} The step function, job and repository of the entry.
 */
async function hooked(t) {
  const { add, step, reviewed, different, run } = await patches(t);
  const { jobs, nodes, queue, settings } = t.services;
  await add(reviewed);
  await run('branch', '-f', 'main', different);
  const { state, integration: id } = await step();
  assert.equal(state, 'rebasing');
  const integration = await jobs.get(String(id));
  await settings.update('gitPolicy', {
    prePush: [{ command: ['npm', 'run', 'lint'] }],
  });
  /** @param {string} node - A live node that asks for work in vain
   * @param {{noGitHooks?:boolean,unavailable?:Record<string,string>}} offer - Why */
  async function refuse(node, offer) {
    await nodes.register({
      id: node,
      name: node,
      role: 'standalone',
      version: '1',
    });
    const request = { nodeId: node, unavailable: {}, ...offer };
    const job = await queue.lease(request);
    assert.equal(job, null);
  }
  return { step, integration, refuse };
}

it('fails an entry whose integration no node can run because of Git hooks', async () => {
  await using t = await createTestServices();
  const { step, integration, refuse } = await hooked(t);
  await refuse('node', { noGitHooks: true });
  const stuck = await step();
  assert.equal(stuck.state, 'failed');
  assert.match(String(stuck.reason), /the agent user that Git hooks need/);
  const { state } = await t.services.jobs.get(integration.id);
  assert.equal(state, 'cancelled');
});

it('lets an entry wait for a node that can run its Git hooks but is busy or away', async () => {
  const by = { by: 'test' };
  const limited = 'has no account outside cooldown or usage limits';
  // Nodes are listed by name.
  for (const [plain, capable] of [
    ['a', 'b'],
    ['b', 'a'],
  ]) {
    await using t = await createTestServices();
    const { nodes, queue } = t.services;
    const { step, integration, refuse } = await hooked(t);
    const { id, provider } = integration;
    /** @param {string} hold - Why the job waits, for the queue page */
    const waits = async hold => {
      const entry = await step();
      assert.equal(entry.state, 'rebasing', `${capable}: ${hold}`);
      const all = await nodes.list();
      const reason = await queue.jobHold(id, all);
      assert.equal(reason, hold, capable);
    };
    await refuse(capable, { unavailable: { [provider]: limited } });
    await refuse(plain, { noGitHooks: true });
    await waits(`${getProvider(provider).label} ${limited}`);

    await nodes.setDraining(capable, true, by);
    await waits('no matching node has the agent user that Git hooks need');
    await nodes.setDraining(capable, false, by);
    t.clock.advance(STALE_AFTER_MS + 1);
    await refuse(plain, { noGitHooks: true });
    await waits('no matching node has the agent user that Git hooks need');

    await nodes.remove(capable, by);
    const alone = await step();
    assert.equal(alone.state, 'failed', capable);
  }
});

it('checks the full reviewed range after a pre-enrollment revert', async () => {
  for (const path of ['enrollment', 'sweep', 'report', 'missing base']) {
    await using t = await createTestServices();
    const { add, step, finish, reviewed, base, run } = await patches(t);
    const empty = await run('rev-parse', `${base}^{tree}`);
    const reverted = await run(
      'commit-tree',
      empty,
      '-p',
      reviewed,
      '-m',
      'undo A'
    );
    const blob = await run('hash-object', '-w', '/dev/null');
    /**
     * @param {string} parent - Apply B with or without A
     * @returns {Promise<string>}
     */
    async function append(parent) {
      await run('read-tree', parent);
      await run(
        'update-index',
        '--add',
        '--cacheinfo',
        '100644',
        blob,
        'second'
      );
      const tree = await run('write-tree');
      return run('commit-tree', tree, '-p', parent, '-m', 'B');
    }
    const head = await append(reviewed);
    const partial = await append(reverted);
    await run('branch', '-f', 'topic', head);
    await run(
      'branch',
      '-f',
      'main',
      path === 'enrollment' ? partial : reverted
    );
    await add(head, 'topic', path === 'missing base' ? null : base);
    if (path === 'report') {
      const active = await step();
      const integration = await t.services.jobs.get(String(active.integration));
      assert.ok(integration.prompt.includes(base));
    }
    await run('branch', '-f', 'main', partial);
    if (path === 'report') {
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: partial,
        commit: partial,
        committed: false,
        commits: 0,
      });
    }
    const result = await step();
    const refused = ['report', 'missing base'].includes(path);
    assert.equal(result.state, refused ? 'failed' : 'rebasing', path);
  }
});

it('prefers independent tree verification over integration reports', async () => {
  for (const present of [false, true]) {
    await using t = await createTestServices();
    const { add, step, finish, reviewed, copy, different, run } =
      await patches(t);
    await run('branch', '-f', 'main', different);
    await add(reviewed);
    const first = await step();
    const moved = present ? copy : different;
    await run('branch', '-f', 'main', moved);
    const stillRunning = await step();
    assert.equal(stillRunning.integration, first.integration);
    const job = await t.services.jobs.get(String(first.integration));
    assert.equal(job.state, present ? 'cancelled' : 'queued');
    if (!present) {
      await finish('INTEGRATED\nEQUIVALENCE: COMPLETE', {
        baseCommit: moved,
        commit: moved,
        committed: false,
        commits: 0,
      });
    }
    const done = await step();
    assert.equal(done.state, present ? 'landed-equivalent' : 'failed');
    if (present) {
      assert.equal(done.observedBase, moved);
      assert.ok(
        t.eventsOf('alert').some(e => e.data.resolves === 'review.autopilot')
      );
      assert.equal(
        t.eventsOf('alert').some(e => e.data.level === 'warn'),
        false
      );
    }
  }
});

it('sweeps a waiting ancestor', async () => {
  await using t = await createTestServices();
  const { add, step, run, head } = await setup(t);
  await add();
  await run('branch', '-f', 'main', head);
  const done = await step();
  assert.equal(done.state, 'landed-equivalent');
  assert.match(String(done.reason), /already/i);
  assert.ok(
    t.eventsOf('alert').some(e => e.data.resolves === 'review.autopilot')
  );
});
it('records an equivalent patch with another commit id at admission', async () => {
  await using t = await createTestServices();
  const { add, step, run, base } = await setup(t);
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', base);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, 'new');
  const tree = await run('write-tree');
  const a = await run('commit-tree', tree, '-p', base, '-m', 'a');
  const b = await run('commit-tree', tree, '-p', base, '-m', 'b');
  await run('branch', '-f', 'main', a);
  await run('branch', '-f', 'topic', b);
  await add(b);
  const equivalent = await step();
  assert.equal(equivalent.state, 'landed-equivalent');
  assert.equal(equivalent.candidate, a);
});

it('detects a two-commit change squashed onto main after integration failed', async () => {
  await using t = await createTestServices();
  const { add, step, run, base, reviewed, finish } = await patches(t);
  const blob = await run('hash-object', '-w', '/dev/null');
  await run('read-tree', reviewed);
  await run('update-index', '--add', '--cacheinfo', '100644', blob, 'second');
  const tree = await run('write-tree');
  const head = await run('commit-tree', tree, '-p', reviewed, '-m', 'second');
  const squash = await run('commit-tree', tree, '-p', base, '-m', 'both');
  await run('branch', '-f', 'topic', head);
  const external = await run(
    'commit-tree',
    tree,
    '-p',
    base,
    '-m',
    'external-empty',
    '-m',
    'other'
  );
  const empty = await run('rev-parse', `${base}^{tree}`);
  const tip = await run('commit-tree', empty, '-p', external, '-m', 'undo');
  await run('branch', '-f', 'main', tip);
  await add(head);
  await step();
  await finish('BLOCKER', { baseCommit: tip });
  const failed = await step();
  assert.equal(failed.state, 'failed');
  await run('branch', '-f', 'main', squash);
  const done = await step();
  assert.equal(done.state, 'landed-equivalent');
  assert.equal(done.observedBase, squash);
});

for (const scenario of ['valid', 'cycle', 'revoked']) {
  it(`preserves dependencies of a removed predecessor (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, { mergeMethod: 'keep' });
    const { add, ctx, p, base } = repo;
    const before = await addFile(repo, base, 'before');
    const prerequisite = await add(before, 'before');
    const head = await addFile(repo, base, 'first');
    const first = await add(head, 'first', base, { depends: [prerequisite] });
    const after = await addFile(repo, base, 'after');
    const dependent = await add(after, 'after', base, { depends: [first] });
    await control(ctx, { action: 'remove', id: first }, 'owner', true);
    if (scenario === 'revoked') {
      const review = await t.services.jobs.latestReview(first);
      assert.ok(review);
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({ ...review.metadata, verdict: 'CHANGES REQUESTED' }),
        review.id,
      ]);
    }
    const fix = await addFile(repo, head, 'fix');
    const prior = await readLane(ctx, p);
    if (scenario === 'cycle') {
      await assert.rejects(
        add(fix, 'fix', head, { parentId: first, depends: [dependent] }),
        /dependency cycle/
      );
      const unchanged = await readLane(ctx, p);
      assert.deepEqual(unchanged, prior);
      return;
    }
    const next = await add(fix, 'fix', head, { parentId: first });
    const { entries } = await readLane(ctx, p);
    const valid = scenario === 'valid';
    assert.deepEqual(
      entries.find(e => e.id === next)?.depends,
      valid ? [prerequisite] : []
    );
    assert.deepEqual(entries.find(e => e.id === dependent)?.depends, [
      valid ? next : first,
    ]);
    assert.equal(
      entries.find(e => e.id === first)?.supersededBy,
      valid ? next : undefined
    );
  });
}

for (const scenario of ['single', 'multiple', 'removed replacement', 'cycle']) {
  it(`follows replacements of a removed predecessor's prerequisite (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await setup(t, {
      mergeMethod: 'keep',
      approvalMode: 'standing',
      checks: [],
    });
    const { add, ctx, p, base, step } = repo;
    await control(ctx, { action: 'grant', id: p.id }, 'person:operator', true);
    const before = await addFile(repo, base, 'before');
    const prerequisite = await add(before, 'before');
    const head = await addFile(repo, base, 'first');
    const first = await add(head, 'first', base, { depends: [prerequisite] });
    const after = await addFile(repo, base, 'after');
    const dependent = await add(after, 'after', base, { depends: [first] });
    await control(ctx, { action: 'remove', id: first }, 'owner', true);
    const update = await addFile(repo, before, 'update');
    let current = await add(update, 'update', before, {
      parentId: prerequisite,
      depends: scenario === 'cycle' ? [dependent] : [],
    });
    if (scenario === 'multiple') {
      const latest = await addFile(repo, update, 'latest');
      current = await add(latest, 'latest', update, { parentId: current });
    }
    let previous = first;
    if (scenario === 'removed replacement') {
      const interim = await addFile(repo, head, 'interim');
      previous = await add(interim, 'interim', head, { parentId: first });
      await control(ctx, { action: 'remove', id: previous }, 'owner', true);
    }
    const fix = await addFile(repo, head, 'fix');
    const prior = await readLane(ctx, p);
    const enroll = () => add(fix, 'fix', head, { parentId: first });
    if (scenario === 'cycle') {
      await assert.rejects(enroll(), /dependency cycle/);
      const unchanged = await readLane(ctx, p);
      assert.deepEqual(unchanged, prior);
      return;
    }
    const next = await enroll();
    const { entries } = await readLane(ctx, p);
    assert.deepEqual(entries.find(e => e.id === first)?.depends, [
      prerequisite,
    ]);
    const links = new Map(entries.map(e => [e.id, e.supersededBy]));
    if (previous !== first) {
      assert.equal(links.get(first), previous);
    }
    assert.equal(links.get(previous), next);
    assert.deepEqual(entries.find(e => e.id === next)?.depends, [current]);
    assert.deepEqual(entries.find(e => e.id === dependent)?.depends, [next]);
    await control(
      ctx,
      { action: 'priority', id: next, priority: 999 },
      'owner',
      true
    );
    // Once the prerequisite lands the worker can rebase the fix onto it.
    for (let i = 0; i < 9; i++) {
      const active = await step(next);
      if (active.state === 'rebasing') {
        break;
      }
    }
    const final = await readLane(ctx, p);
    assert.equal(final.entries.find(e => e.id === current)?.state, 'landed');
    assert.equal(final.entries.find(e => e.id === next)?.state, 'rebasing');
    assert.equal(final.entries.find(e => e.id === dependent)?.state, 'waiting');
  });
}

for (const depth of [1, 2]) {
  it(`rejects cyclic supersession at dependency depth ${depth}`, async () => {
    await using t = await createTestServices();
    const { add, run, ctx, p, base, moved, step } = await setup(t);
    const first = await add();
    let parent = first;
    const tree = await run('rev-parse', `${base}^{tree}`);
    for (let i = 0; i < depth; i++) {
      const branch = `dep${i}`;
      const head = await run('commit-tree', tree, '-p', base, '-m', branch);
      await run('branch', branch, head);
      parent = await add(head, branch, base, { depends: [parent] });
    }
    const before = await readLane(ctx, p);
    await run('branch', 'fix', moved);
    await assert.rejects(
      add(moved, 'fix', base, { parentId: first, depends: [parent] }),
      /dependency cycle/
    );
    const after = await readLane(ctx, p);
    assert.deepEqual(after, before);
    const original = before.entries.find(e => e.id === first);
    assert.ok(original);
    original.depends = [parent];
    await t.services.kv.set('merge.queue', before.key, before);
    const legacy = await step(first);
    assert.equal(legacy.state, 'failed');
    assert.match(String(legacy.reason), /dependency cycle/);
  });
}

for (const driver of DRIVERS) {
  it(`fences competing landers and replaces a dead holder on ${driver}`, async context => {
    context.mock.timers.enable({ apis: ['setInterval'] });
    await using t = await createTestServices({ driver });
    const { ctx, p, add, step } = await setup(t);
    const key = leaseKey(p.source, 'main');
    const id = await add();
    const { kv } = t.services;
    await leased(ctx, key, async token => {
      const held = await kv.get('merge.leases', key);
      assert.equal(held.id, token);
      assert.equal(held.heartbeat, held.started);
      t.clock.advance(60000);
      context.mock.timers.tick(60000);
      const waiting = await step(id);
      // The timer does not wait for its write, which PostgreSQL can finish later.
      await waitUntil(
        async () => {
          const lease = await kv.get('merge.leases', key);
          return lease.heartbeat === t.clock.now();
        },
        { what: 'the landing lease to renew' }
      );
      const renewed = await kv.get('merge.leases', key);
      assert.equal(renewed.id, token);
      assert.equal(renewed.heartbeat, t.clock.now());
      assert.equal(renewed.until, held.until + 60000);
      assert.equal(waiting.state, 'waiting');
      assert.equal(waiting.rebases, undefined);
    });
    const released = await kv.get('merge.leases', key);
    assert.equal(released, undefined);
    await kv.set('merge.leases', key, { id: 'dead', until: t.clock.now() - 1 });
    const next = await step(id);
    assert.equal(next.state, 'checking');
    assert.equal(next.integration, undefined);
  });
  it(`discards speculative work after failed checks on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    await t.services.settings.update('mergeQueue', {
      checks: [['test']],
      gateRepairAttempts: 0,
    });
    const { add, step, finish, base, head, moved, run } = await setup(t);
    await run('branch', 'other', moved);
    const first = await add();
    const second = await add(moved, 'other');
    const stacked = await step(second);
    assert.equal(stacked.stackedOn, first);
    const integration = await t.services.jobs.get(String(stacked.integration));
    assert.equal(integration.baseRef, head);
    await finish('BLOCKER: conflict with earlier candidate', {
      baseCommit: head,
    });
    await finish('', {
      baseCommit: head,
      mergeReport: [`1-${'b'.repeat(64)}`],
    });
    const unjudged = await step(first);
    assert.equal(unjudged.state, 'checking');
    await finish('', { baseCommit: base, mergeReport: ['ok'] });
    const failed = await step(first);
    assert.equal(failed.state, 'failed');
    assert.match(String(failed.reason), /New failures/);
    const rebuilt = await step(second);
    assert.equal(rebuilt.base, base);
    assert.equal(rebuilt.candidate, moved);
    assert.equal(rebuilt.state, 'checking');
    assert.equal(rebuilt.rebases, undefined);
    assert.equal(rebuilt.checks?.length, 1);
  });
  it(`lands two stacked heads in order on ${driver}`, async () => {
    await using t = await createTestServices({ driver });
    await t.services.settings.update('mergeQueue', { maxRetries: 0 });
    const { ctx, add, step, base, head, run } = await setup(t);
    const tree = await run('rev-parse', `${head}^{tree}`);
    const child = await run('commit-tree', tree, '-p', head, '-m', 'child');
    await run('branch', 'child', child);
    const first = await add();
    const second = await add(child, 'child');
    const stacked = await step(second);
    assert.equal(stacked.base, head);
    assert.equal(stacked.candidate, child);
    assert.equal(stacked.stackedOn, first);
    await step();
    /** @param {string} id - Entry
     * @param {string} candidate - Tested head
     * @param {string} expected - Tested base */
    async function land(id, candidate, expected) {
      await control(
        ctx,
        { action: 'approve', id, candidate, expected },
        'person:operator',
        true
      );
      await step(id);
      const landed = await step(id);
      assert.equal(landed.state, 'landed', landed.reason);
    }
    await land(first, head, base);
    const ready = await step(second);
    assert.equal(ready.rebases, undefined);
    assert.equal(ready.integration, undefined);
    await land(second, child, head);
    const tip = await run('rev-parse', 'main');
    assert.equal(tip, child);
  });
}

it('limits preparation to the configured depth', async () => {
  await using t = await createTestServices();
  const { run, add, step, head, ctx, p } = await setup(t, {
    approvalMode: 'standing',
  });
  await holdFirst(ctx, p);
  const tree = await run('rev-parse', `${head}^{tree}`);
  const second = await run('commit-tree', tree, '-p', head, '-m', 'second');
  const third = await run('commit-tree', tree, '-p', second, '-m', 'third');
  await run('branch', 'second', second);
  await run('branch', 'third', third);
  await add();
  await add(second, 'second');
  const id = await add(third, 'third');
  const pending = await step(id);
  assert.equal(pending.state, 'waiting');
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(e => e.candidate),
    [head, second, undefined]
  );
  await t.services.settings.update('mergeQueue', { preparationConcurrency: 3 });
  const prepared = await step(id);
  assert.equal(prepared.candidate, third);
  assert.equal(prepared.base, second);
});

it('never fast-forwards commits below the reviewed range', async () => {
  await using t = await createTestServices();
  const { add, step, run, head } = await setup(t);
  const tree = await run('rev-parse', `${head}^{tree}`);
  const next = await run('commit-tree', tree, '-p', head, '-m', 'reviewed');
  await run('branch', '-f', 'topic', next);
  await add(next, 'topic', head);
  const entry = await step();
  assert.equal(entry.direct, undefined);
  assert.equal(entry.state, 'rebasing', entry.reason);
});

it('integrates reviewed commits without an accepted signature', async () => {
  await using t = await createTestServices();
  const { add, step, finish, run, base, ctx } = await setup(t, {
    requireSignature: true,
  });
  const { privateKey, publicKey } = await generateSshKey(keyTools(), 'test');
  await t.services.settings.update('executor', { signing: { publicKey } });
  const key = join(t.paths.home, 'signer');
  await writeFile(key, privateKey, { mode: 0o600 });
  const id = await add();
  const unsigned = await step(id);
  assert.equal(unsigned.state, 'rebasing', unsigned.reason);
  assert.equal(unsigned.direct, undefined);
  await finish('BLOCKER', { baseCommit: base });
  await control(ctx, { action: 'remove', id }, 'owner', true);
  const tree = await run('rev-parse', `${base}^{tree}`);
  const head = await run(
    '-c',
    'gpg.format=ssh',
    '-c',
    `user.signingkey=${key}`,
    'commit-tree',
    '-S',
    tree,
    '-p',
    base,
    '-m',
    'signed'
  );
  await run('branch', 'signed', head);
  const other = await add(head, 'signed');
  const signed = await step(other);
  assert.equal(signed.direct, true, signed.reason);
});

it('shows every waiting entry of a paused queue as blocked', async () => {
  await using t = await createTestServices();
  const { add, ctx, p, moved, run } = await setup(t);
  await run('branch', 'other', moved);
  await add();
  await add(moved, 'other');
  await control(ctx, { action: 'pause', id: p.id }, 'owner', true);
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    summary(lane, t.clock.now()).map(e => e.status),
    ['Blocked · paused', 'queued behind 1 · Blocked · paused']
  );
});
