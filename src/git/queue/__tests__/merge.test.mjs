import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { MERGE_ROUTES } from '#api/routes/merge-queue.mjs';
import { addOwner, createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';

import { generateSshKey, keyTools } from '../../keys.mjs';
import { saveOutcome } from '../audit.mjs';
import { regressions } from '../evidence.mjs';
import { fastForward } from '../fast-forward.mjs';
import { prune } from '../hygiene.mjs';
import { control, controls, nextEntry, readLane, saveLane } from '../merge.mjs';
import { processProject, tick } from '../processor.mjs';
import { approver } from '../standing-grant.mjs';
import { repository } from './merge-repo.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Lane} from '../merge.mjs' */

it('orders eligible work, skips failed dependencies and gates standing approvals', () => {
  const first = {
    id: 'a',
    priority: 0,
    review: 'r',
    head: 'head',
    reviewedAt: 10,
    depends: [],
    state: 'waiting',
  };
  const dependent = { ...first, id: 'b', priority: 3, depends: ['a'] };
  /** @type {Lane} */
  const lane = {
    project: 'p',
    key: 'k',
    terms: 't',
    name: 'project',
    base: 'main',
    paused: false,
    entries: [dependent, first, { ...first, id: 'c' }],
  };
  assert.equal(nextEntry(lane), first);
  for (const state of ['unknown: verify', 'needs verification']) {
    first.state = state;
    assert.equal(nextEntry(lane), undefined);
  }
  first.state = 'failed';
  assert.equal(nextEntry(lane)?.id, 'c');
  first.state = 'landed';
  assert.equal(nextEntry(lane), dependent);
  lane.paused = true;
  assert.equal(nextEntry(lane), undefined);
  lane.grant = { actor: 'owner', since: 9, until: 20 };
  const standing = { approvalMode: 'standing', autoLandAfterRepair: true };
  /** @param {number} now - Current time
   * @param {object} [changes] - Other settings */
  const by = (now, changes) =>
    approver(
      lane,
      dependent,
      now,
      /** @type {any} */ ({ ...standing, ...changes })
    );
  assert.equal(by(19), 'owner');
  assert.equal(by(19, { approvalMode: 'per-entry' }), undefined);
  assert.equal(by(20), undefined);
  delete lane.grant;
  assert.equal(by(15), undefined);
});
it('rejects unsupported cancel, edit and bulk commands before dispatch', () => {
  for (const action of ['cancel', 'edit', 'bulk']) {
    assert.equal(controls.safeParse({ action, id: 'a' }).success, false);
  }
});

it('accepts fixed or identical baseline failures and blocks new failures', () => {
  assert.deepEqual(
    regressions(['1-a', '1-b', 'ok', '1-d'], ['ok', '1-b', '1-c', '1-e']),
    [3, 4]
  );
});

for (const scenario of [
  'exit1',
  'exit255',
  'refused',
  'unreadable',
  'cleanup',
  'postmove',
  'move',
  'lease',
  'land',
  'delete',
  'rewrite',
  'source-tip',
  'failure',
  'diverge',
  'unknown',
  'uncertain',
]) {
  it(`gates a real fast-forward: ${scenario}`, async () => {
    const move = scenario === 'move';
    await using t = await createTestServices();
    const ctx = /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        ...t,
        isLeader: () => true,
        verifyLeader: async () => {
          if (scenario === 'lease') {
            await run('push', source, `${moved}:refs/heads/main`);
          } else if (scenario === 'source-tip') {
            await run('branch', '-f', 'topic', moved);
          }
          return true;
        },
        log: console,
      })
    );
    await addOwner(t, 'owner');
    const { source, run, head, base, moved } = await repository(t.paths.home);
    const { projects, queue } = t.services;
    const p = await projects.create({
      name: 'demo',
      sourceKind: 'git',
      source,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        land: {
          enabled: true,
          queueFixOnFailure: ['land', 'uncertain'].includes(scenario),
          requireSignature: false,
          checks: [['npm', 'test']],
        },
      },
    });
    const mergeSource = createHash('sha256').update(source).digest('hex');
    const input = { project: p.id, title: 'work', prompt: 'test' };
    const job = await queue.enqueue(
      { ...input, branch: 'topic' },
      { by: 'test' }
    );
    const id = job.id;
    /** @param {string} resultSummary - Outcome
     * @param {object} metadata - Executor evidence */
    async function finish(resultSummary, metadata) {
      const leased = await queue.lease({ nodeId: 'node' });
      assert.ok(leased);
      await queue.complete(leased.id, leased.leaseToken, {
        resultSummary,
        metadata: { mergeSource, ...metadata },
      });
    }
    await finish('Done', { commit: head, baseCommit: base, pushed: true });
    await t.services.reviews.tick();
    const [review] = await queue.list();
    assert.equal(review.baseRef, head);
    await finish(
      `Review complete.\n\n\`\`\`vespiary-review\n${JSON.stringify({ version: 1, head, status: 'complete', inspected: { sha: head, files: ['file.txt'], checks: [{ command: 'git diff', result: 'clean' }] }, findings: [] })}\n\`\`\``,
      { baseCommit: head, reviewFiles: ['file.txt'] }
    );
    await t.services.reviews.tick();
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.equal(lane.entries[0]?.state, 'checking', lane.entries[0]?.reason);
    assert.equal(lane.entries[0].integration, undefined);
    await finish('', {
      baseCommit: head,
      mergeReport: [`1-${(scenario === 'failure' ? 'b' : 'a').repeat(64)}`],
    });
    await tick(ctx);
    await finish('', {
      baseCommit: base,
      mergeReport: [`1-${'a'.repeat(64)}`],
    });
    await tick(ctx);
    const pending = await readLane(ctx, p);
    if (scenario === 'failure') {
      assert.equal(pending.entries[0].state, 'failed');
      await control(ctx, { action: 'remove', id }, 'agent', false);
      await assert.rejects(
        control(ctx, { action: 'retry', id }, 'owner', true)
      );
      const removed = await readLane(ctx, p);
      assert.equal(removed.entries[0].state, 'removed');
      return;
    }
    assert.equal(pending.entries[0].state, 'needs decision');
    const approve = {
      action: /** @type {const} */ ('approve'),
      id,
      candidate: head,
      expected: base,
    };
    await assert.rejects(control(ctx, approve, 'agent', false));
    await assert.rejects(
      control(ctx, { ...approve, candidate: base }, 'person:owner', true)
    );
    await assert.rejects(control(ctx, approve, 'test', true));
    await assert.rejects(
      control(ctx, { ...approve, expected: head }, 'person:owner', true)
    );
    await control(ctx, approve, 'person:owner', true);
    await tick(ctx);
    const dependent = await queue.enqueue(input, { by: 'test' });
    await finish('Done', { commit: moved, baseCommit: base, pushed: true });
    await queue.enqueue(
      { ...input, parentId: dependent.id, kind: 'review', mode: 'ro' },
      { by: 'test' }
    );
    await finish('APPROVED', { baseCommit: moved });
    await control(
      ctx,
      { action: 'add', id: dependent.id, depends: [id] },
      'test',
      false
    );
    const { audit, kv } = t.services;
    const record = audit.record;
    if (scenario === 'land') {
      audit.record = async entry => {
        await record(entry);
        throw new Error('audit unavailable');
      };
    }
    const set = kv.set;
    if (scenario === 'uncertain') {
      kv.set = async (...args) => {
        if (args[0] === 'merge.audit') {
          throw new Error('write failed');
        }
        await set(...args);
      };
    }
    const unreadable = ['unreadable', 'cleanup'].includes(scenario);
    let cleanupState = '';
    if (['cleanup', 'exit1'].includes(scenario)) {
      const get = kv.get;
      kv.get = async (...args) => {
        if (args[0] === 'git.minted') {
          const saved = await readLane(ctx, p);
          cleanupState = saved.entries[0].state;
          throw new Error('cleanup unavailable');
        }
        return get(...args);
      };
    }
    /** Simulate concurrent changes to the remote. */
    async function changeRemote() {
      if (scenario === 'delete') {
        await run('branch', '-D', 'topic');
      }
      if (scenario === 'rewrite') {
        await run('branch', '-f', 'topic', moved);
      }
      if (scenario === 'diverge') {
        await run('branch', '-f', 'main', moved);
      }
      if (unreadable || ['exit1', 'exit255', 'refused'].includes(scenario)) {
        const bin = join(t.paths.home, 'bin');
        await mkdir(bin);
        ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
        await writeFile(
          join(bin, 'git'),
          `#!/bin/sh
PATH=\${PATH#*:}
if [ "$1" = push ]; then
  ${scenario === 'refused' ? 'exit 1' : 'git "$@" || exit 99'}
  touch attempted
  exit ${scenario === 'exit255' ? 255 : 1}
fi
${unreadable ? 'if [ -f attempted ]; then exit 128; fi' : ''}
exec git "$@"
`,
          { mode: 0o700 }
        );
      }
      if (['move', 'postmove', 'unknown', 'exit255'].includes(scenario)) {
        const tree = await run('rev-parse', `${head}^{tree}`);
        let next = moved;
        if (scenario === 'unknown') {
          next = await run('commit-tree', tree, '-m', 'unrelated');
        }
        if (scenario === 'exit255') {
          next = await run('commit-tree', tree, '-p', head, '-m', 'later');
        }
        await writeFile(
          join(
            t.paths.home,
            'remote.git',
            'hooks',
            move ? 'pre-receive' : 'post-receive'
          ),
          `#!/bin/sh
echo ${next} >refs/heads/main
`,
          { mode: 0o700 }
        );
      }
    }
    await changeRemote();
    await Promise.all([
      processProject(ctx, p, 'main'),
      processProject(ctx, p, 'main'),
    ]);
    const final = await readLane(ctx, p);
    const status = new Map([
      ['unreadable', 1],
      ['cleanup', 1],
      ['refused', 1],
      ['move', 1],
      ['postmove', 0],
      ['exit255', 255],
    ]).get(scenario);
    if (['delete', 'rewrite', 'exit1'].includes(scenario)) {
      await verifyTerminal();
      return;
    }
    /** Check deletion or a lost acknowledgement. */
    async function verifyTerminal() {
      if (scenario === 'exit1') {
        return verifyReadBack();
      }
      assert.equal(final.entries[0].state, 'retired');
      const retired = await audit.list({ action: 'merge.retired' });
      assert.equal(retired.length, 1);
      return;
    }
    if (status !== undefined) {
      await verifyPause();
      return;
    }
    /** Verify diagnostics and persistence across a second tick. */
    async function verifyPause() {
      if (scenario === 'cleanup') {
        assert.equal(cleanupState, 'unknown: verify');
      }
      assert.equal(
        final.entries[0].state,
        'unknown: verify',
        final.entries[0].reason
      );
      assert.equal(final.paused, true);
      const alerts = await t.services.eventsLog.list({ types: ['alert'] });
      const alert = alerts.find(row =>
        String(row.data.text).includes(`${id} unknown: verify`)
      );
      assert.ok(alert);
      const tip = await run('rev-parse', 'main');
      const observed = unreadable ? 'unreadable' : tip;
      assert.ok(
        String(alert.data.text).includes(
          `observed base ${observed}, candidate ${head}, old base ${base}, git exit ${status}`
        ),
        String(alert.data.text)
      );
      await tick(ctx);
      const paused = await readLane(ctx, p);
      assert.deepEqual(paused, final);
      if (scenario === 'refused') {
        await verifyOutcome();
      }
      if (scenario === 'unreadable') {
        assert.equal(tip, head);
        await verifyBlocked();
        await tick(ctx);
        const blocked = await readLane(ctx, p);
        assert.deepEqual(blocked, final);
        await control(
          ctx,
          { action: 'reconcile', id, candidate: head, outcome: 'landed' },
          'owner',
          true
        );
        const reconciled = await readLane(ctx, p);
        assert.equal(reconciled.entries[0].state, 'landed');
      }
    }
    /** An interrupted push may already have landed on the remote. */
    async function verifyBlocked() {
      for (const owner of [false, true]) {
        const actor = owner ? 'owner' : 'agent';
        for (const action of /** @type {const} */ ([
          'remove',
          'retry',
          'priority',
          'up',
          'down',
          'add',
          'fix',
          'approve',
        ])) {
          await assert.rejects(
            control(ctx, { action, id }, actor, owner),
            /needs reconciliation/
          );
        }
      }
      await assert.rejects(
        control(ctx, { action: 'resume', id: p.id }, 'owner', true),
        /needs reconciliation/
      );
    }
    /** Verify the remote after a lost push acknowledgement. */
    async function verifyReadBack() {
      assert.equal(cleanupState, 'landed');
      const reason = 'landed (read-back), git exit 1';
      assert.equal(final.entries[0].state, 'landed', final.entries[0].reason);
      assert.equal(final.entries[0].reason, reason);
      const events = await audit.list({ action: 'merge.landed' });
      assert.equal(events[0].data.reason, reason);
      const revision = await run('rev-parse', 'main');
      assert.equal(revision, head);
      return;
    }
    if (['unknown', 'uncertain', 'source-tip'].includes(scenario)) {
      await verifyOutcome();
      return;
    }
    /** Check recovery against the actual remote history. */
    async function verifyOutcome() {
      if (scenario === 'source-tip') {
        assert.equal(final.entries[0].state, 'failed');
        assert.match(String(final.entries[0].reason), /Reviewed branch moved/);
        const tip = await run('rev-parse', 'main');
        assert.equal(tip, base);
        return;
      }
      kv.set = set;
      assert.equal(final.entries[0].state, 'unknown: verify');
      assert.equal(final.paused, true);
      await tick(ctx);
      const unchanged = await readLane(ctx, p);
      assert.deepEqual(unchanged, final);
      assert.equal(final.entries[0].fix, undefined);
      const decision = {
        action: /** @type {const} */ ('reconcile'),
        id,
        candidate: head,
        outcome: /** @type {const} */ ('landed'),
      };
      await assert.rejects(control(ctx, decision, 'agent', false));
      if (scenario === 'unknown') {
        const legacy = structuredClone(final);
        legacy.entries[0].state = 'needs verification';
        const updates = t.eventsOf('merge.updated').length;
        await saveLane(ctx, final, legacy);
        assert.equal(t.eventsOf('merge.updated').length, updates + 1);
        await verifyBlocked();
        const tip = await run('rev-parse', 'main');
        await assert.rejects(
          control(ctx, decision, 'owner', true),
          /contradicts/
        );
        await control(
          ctx,
          { ...decision, outcome: 'not-landed' },
          'owner',
          true
        );
        const events = await audit.list({ action: 'merge.not-landed' });
        assert.equal(events[0].data.observedBase, tip);
        assert.equal(events[0].data.new, head);
        assert.equal(events[0].data.reconciledBy, 'owner');
      } else {
        const descendant = controls.parse({
          ...decision,
          outcome: 'landed-descendant',
        });
        const inspect = controls.parse({
          action: 'inspect',
          id,
          candidate: head,
        });
        if (scenario === 'refused') {
          const before = await control(ctx, inspect, 'operator', true);
          assert.equal(before?.tip, base);
          assert.equal(before.outcome, 'not-landed');
          await assert.rejects(
            control(ctx, descendant, 'operator', true),
            /contradicts/
          );
          // The interrupted push reaches the server after the worker paused.
          await run('push', source, `${head}:refs/heads/main`);
        }
        const exact = await control(ctx, inspect, 'operator', true);
        assert.equal(exact?.outcome, 'landed');
        await assert.rejects(
          control(ctx, descendant, 'operator', true),
          /contradicts/
        );
        const tree = await run('rev-parse', `${head}^{tree}`);
        const later = await run('commit-tree', tree, '-p', head, '-m', 'later');
        await run('push', source, `${later}:refs/heads/main`);
        await assert.rejects(control(ctx, inspect, 'agent', false), /Owner/);
        await assert.rejects(control(ctx, descendant, 'agent', false), /Owner/);
        const preview = await control(ctx, inspect, 'operator', true);
        assert.equal(preview?.tip, later);
        assert.equal(preview.outcome, 'landed-descendant');
        assert.match(preview.explanation, /recorded base/);
        const inspected = await readLane(ctx, p);
        assert.deepEqual(inspected, final);
        if (scenario === 'refused') {
          const invalid = structuredClone(final);
          invalid.entries[0].state = 'needs verification';
          await saveLane(ctx, final, invalid);
          await assert.rejects(
            control(ctx, descendant, 'operator', true),
            /Cannot confirm/
          );
          const wrongBase = structuredClone(final);
          wrongBase.entries[0].base = moved;
          await saveLane(ctx, invalid, wrongBase);
          await assert.rejects(
            control(ctx, descendant, 'operator', true),
            /recorded base/
          );
          await saveLane(ctx, wrongBase, final);
        }
        await assert.rejects(
          control(ctx, decision, 'operator', true),
          /contradicts/
        );
        await assert.rejects(
          control(
            ctx,
            { ...decision, outcome: 'not-landed' },
            'operator',
            true
          ),
          /contradicts/
        );
        await control(ctx, descendant, 'operator', true);
        const resolved = await readLane(ctx, p);
        assert.equal(resolved.entries[0].state, 'landed');
        assert.equal(resolved.entries[0].candidate, head);
        assert.equal(resolved.entries[0].observedBase, later);
        await assert.rejects(
          control(ctx, descendant, 'operator', true),
          /ambiguous landing/
        );
        await assert.rejects(
          control(ctx, { action: 'retry', id }, 'operator', true)
        );
        await assert.rejects(
          control(ctx, { action: 'add', id }, 'operator', true)
        );
        const events = await audit.list({ action: 'merge.landed' });
        assert.equal(events.length, 1);
        assert.equal(events[0].actor, 'operator');
        assert.equal(events[0].data.outcome, 'landed-descendant');
        assert.equal(events[0].data.observedBase, later);
        assert.equal(events[0].data.old, base);
        assert.equal(events[0].data.new, head);
        assert.equal(events[0].data.approver, 'person:owner');
      }
      await control(ctx, { action: 'resume', id: p.id }, 'owner', true);
      const recovered = await readLane(ctx, p);
      assert.equal(
        nextEntry(recovered)?.id,
        scenario === 'unknown' ? id : dependent.id
      );
      if (scenario !== 'unknown') {
        await tick(ctx);
        const advanced = await readLane(ctx, p);
        const next = advanced.entries.find(e => e.id === dependent.id);
        const tip = await run('rev-parse', 'main');
        assert.equal(tip, recovered.entries[0].observedBase);
        assert.equal(next?.state, 'rebasing');
        assert.equal(next.base, tip);
      }
    }
    assert.equal(
      final.entries[0].state,
      scenario === 'land' ? 'landed' : 'waiting',
      final.entries[0].reason
    );
    const sha = await run('rev-parse', 'main');
    if (scenario === 'land') {
      assert.equal(sha, head);
      assert.equal(final.entries[0].fix, undefined);
      assert.equal(nextEntry(final)?.id, dependent.id);
      audit.record = record;
      const pendingAudits = await kv.keys('merge.audit');
      assert.equal(pendingAudits.length, 1);
      await tick(ctx);
      await tick(ctx);
      const delivered = await audit.list({ action: 'merge.landed' });
      assert.equal(delivered.length, 1);
      const drained = await kv.keys('merge.audit');
      assert.deepEqual(drained, []);
      return;
    }
    assert.equal(sha, ['diverge', 'lease'].includes(scenario) ? moved : base);
    assert.equal(final.entries[0].approved, undefined);
    t.clock.advance(60000);
    await tick(ctx);
    const retried = await readLane(ctx, p);
    assert.equal(retried.entries[0].state, 'rebasing');
    assert.notEqual(
      retried.entries[0].integration,
      lane.entries[0].integration
    );
  });
}

it('rejects unsigned candidates and fences a concurrent update at push time', async () => {
  await using t = await createTestServices();
  const { source, base, head, moved, run } = await repository(t.paths.home);
  const target = {
    source,
    base: 'main',
    branch: 'topic',
    expected: base,
    head,
    reviewed: head,
    reviewedBase: base,
    verify: true,
  };
  const options = {
    cwd: join(t.paths.home, 'verify'),
    env: { PATH: process.env.PATH ?? '', HOME: t.paths.home },
  };
  await mkdir(options.cwd);
  await assert.rejects(
    fastForward(options, target, async () => {}),
    /Unsigned/
  );
  options.cwd = join(t.paths.home, 'race');
  await mkdir(options.cwd);
  const result = await fastForward(
    options,
    { ...target, verify: false },
    async () => {
      await run('push', source, `${moved}:refs/heads/main`);
    }
  );
  assert.equal(result?.confirmed, false);
  const sha = await run('rev-parse', 'main');
  assert.equal(sha, moved);
  options.cwd = join(t.paths.home, 'divergent');
  await mkdir(options.cwd);
  await assert.rejects(
    fastForward(
      options,
      { ...target, verify: false, expected: moved },
      async () => {}
    ),
    /tested base/
  );
});

it('rejects forged review data, applies a manual queue policy and picks the last fix', async () => {
  await using t = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, isLeader: () => true, log: console })
  );
  const { projects, queue } = t.services;
  const source = `file://${t.paths.home}/missing.git`;
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { review: { enabled: false }, land: { enabled: true } },
  });
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const mergeSource = createHash('sha256').update(source).digest('hex');
  const commit = 'a'.repeat(40);
  /** @param {string} resultSummary - Verdict
   * @param {object} metadata - Executor records */
  async function finish(resultSummary, metadata) {
    const leased = await queue.lease({ nodeId: 'node' });
    assert.ok(leased);
    await queue.complete(leased.id, leased.leaseToken, {
      resultSummary,
      metadata: { mergeSource, ...metadata },
    });
  }
  await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
  const root = await queue.enqueue(
    { ...input, branch: 'work', metadata: { commit, pushed: true } },
    { by: 'test' }
  );
  await finish('Done', {});
  await assert.rejects(
    control(ctx, { action: 'add', id: root.id }, 'agent', false),
    /pushed/
  );
  const fix = await queue.enqueue(
    { ...input, branch: 'work-r1' },
    { by: 'test' }
  );
  await finish('Done', { commit, pushed: true });
  const review = {
    ...input,
    parentId: fix.id,
    kind: /** @type {const} */ ('review'),
  };
  await queue.enqueue(review, { by: 'test' });
  await finish('APPROVED\nBLOCKER wrong', { baseCommit: commit });
  await assert.rejects(
    control(ctx, { action: 'add', id: root.id }, 'agent', false),
    /review/
  );
  await queue.enqueue(review, { by: 'test' });
  await finish('APPROVED', { baseCommit: commit });
  await tick(ctx);
  const empty = await readLane(ctx, p);
  assert.equal(empty.entries.length, 0);
  await control(ctx, { action: 'add', id: root.id }, 'agent', false);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries[0].id, fix.id);
});

/** @param {import('#test/types.d.ts').TestServices} t - Queue with a manual clock
 * @param {boolean} [autopilot] - Let the series handle enrollment
 * @param {boolean} [stop] - Stop before work completes
 * @param {boolean} [pushed] - Publish the work on completion */
async function enrollment(t, autopilot = true, stop = false, pushed = true) {
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, isLeader: () => true, log: console })
  );
  const { projects, queue } = t.services;
  const source = `file://${t.paths.home}/missing.git`;
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      ...(autopilot
        ? { mergeQueue: { enabled: true } }
        : { land: { enabled: true } }),
      review: { enabled: autopilot, convergence: 'strict' },
    },
  });
  const mergeSource = createHash('sha256').update(source).digest('hex');
  const input = { project: p.id, title: 'work', prompt: 'edit' };
  const actor = { by: 'test' };
  const head = 'a'.repeat(40);
  /** @param {string} resultSummary - Verdict
   * @param {object} metadata - Git evidence */
  async function finish(resultSummary, metadata) {
    const job = await queue.lease({ nodeId: 'node' });
    assert.ok(job);
    return queue.complete(job.id, job.leaseToken, {
      resultSummary,
      metadata: { mergeSource, ...metadata },
    });
  }
  await control(ctx, { action: 'pause', id: p.id }, 'owner', true);
  const work = await queue.enqueue({ ...input, branch: 'topic' }, actor);
  if (stop) {
    await t.services.reviews.stop(work.id);
  }
  await finish('Done', {
    commit: head,
    pushed,
    pullRequest: { number: 1, state: 'open' },
  });
  const manual = () =>
    queue.enqueue({ ...input, kind: 'review', parentId: work.id }, actor);
  return { ctx, p, work, head, input, actor, manual, finish };
}

for (const structured of [false, true]) {
  it(`revalidates persisted numbered approvals before enrollment (structured ${structured})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, head, manual, finish } = await enrollment(t, false);
    await manual();
    const approval = structured ? `VERDICT: APPROVED ${head}` : 'APPROVED';
    const review = await finish(approval, { baseCommit: head });
    assert.equal(review.metadata.verdict, 'APPROVED');
    assert.equal(review.metadata.reviewCommit, head);
    const pending = await t.services.kv.keys('merge.reviews');
    assert.equal(pending.length, 1);
    const row = await t.store.get(
      'SELECT review_attempt FROM jobs WHERE id=?',
      [review.id]
    );
    assert.ok(Number(row?.review_attempt) > 0);

    // Keep the approval cached by the previous parser until enrollment.
    const counts = 'Blockers: 1, Minors: 0';
    if (structured) {
      await t.store.run(
        'INSERT INTO job_results (job_id, text, at) VALUES (?, ?, ?)',
        [review.id, `${counts}\n${approval}`, review.finishedAt]
      );
    } else {
      await t.store.run('UPDATE jobs SET result_summary=? WHERE id=?', [
        `${approval}\n${counts}`,
        review.id,
      ]);
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    const remaining = await t.services.kv.keys('merge.reviews');
    assert.deepEqual(lane.entries, []);
    assert.deepEqual(remaining, []);
  });
}

for (const scenario of [
  'approved',
  'resolved blocker',
  'unpinned',
  'missing checkout',
  'wrong checkout',
  'superseded',
  'contradictory',
]) {
  it(`recovers a legacy pending merge request only for its original approval: ${scenario}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const { kv, eventsLog } = t.services;
    await manual();
    const review = await finish('APPROVED', { baseCommit: head });
    const key = `${review.finishedAt}-${review.id}`;
    const metadata = {
      mergeSource: review.metadata.mergeSource,
      reviewCommit: scenario === 'unpinned' ? undefined : head,
      baseCommit: scenario === 'missing checkout' ? undefined : head,
      reviewBlocked: false,
    };
    if (scenario === 'wrong checkout') {
      metadata.baseCommit = 'b'.repeat(40);
    }
    /** @type {Record<string, string>} */
    const summaries = {
      contradictory: 'APPROVED\nBlockers: 1, Minors: 0',
      'resolved blocker':
        'APPROVED\nThe 1 blocker from R00 is resolved by the new regression test.',
    };
    const summary = summaries[scenario] ?? 'APPROVED';
    await t.store.run(
      'UPDATE jobs SET metadata=?, result_summary=?, review_attempt=0 WHERE id=?',
      [JSON.stringify(metadata), summary, review.id]
    );
    await kv.set('merge.reviews', key, { project: p.id, id: work.id });
    if (scenario === 'superseded') {
      await manual();
      const newer = await finish('APPROVED', { baseCommit: head });
      await kv.delete('merge.reviews', `${newer.finishedAt}-${newer.id}`);
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
    if (['approved', 'resolved blocker', 'unpinned'].includes(scenario)) {
      assert.deepEqual(
        lane.entries.map(entry => [entry.id, entry.head, entry.review]),
        [[work.id, head, review.id]]
      );
    } else {
      assert.deepEqual(lane.entries, []);
      const alerts = await eventsLog.list({ types: ['alert'] });
      assert.ok(
        alerts.some(event => String(event.data.text).includes(review.id))
      );
    }
  });
}

for (const autopilot of [true, false]) {
  for (const [declaration, count] of /** @type {const} */ ([
    ['The 1 blocker from R00 is resolved by the new regression test.', 0],
    ['Blockers from the prior review are resolved.', 0],
    ['Summary: 0 blockers (1 blocker from R00 was fixed and verified.)', 0],
    ['0 blockers (2 release blockers from the prior review were resolved.)', 0],
    ['0 blockers (1 blocker was fixed and 1 minor was resolved)', 0],
    [
      '0 blockers (1 minor was fixed, 1 blocker was fixed and verified, and 2 blockers were resolved)',
      0,
    ],
    ['0 blockers (1 blocker was fixed and 1 minor remains)', 1],
    ['0 blockers (1 blocker from R00 was not fixed.)', 1],
    ['0 blockers (1 blocker was fixed and 1 blocker remains)', 1],
    ['0 blockers (2 blockers were fixed and 1 remains)', 1],
    ['1 blocker', 1],
    ['Summary: 0 minors (1 blocker: crash)', 1],
    ['Summary: 0 minors (1 blocker remains: crash)', 1],
    ['2 release blockers — crashes', 1],
    ['0 blockers (notes (Severity: BLOCKER))', 1],
    ['0 minors (Release blocker: yes)', 1],
    ['0 blockers (Severity: minor)', 0],
    ['Blocker count: 0', 0],
    ['Blocker count: 1', 1],
    ['Blockers: 1, Minors: 0', 1],
    ['Blockers: 1 (see below)', 1],
    ['Summary: 1 blocker, 0 minors', 1],
    ['1 blocker (see notes, tests, and logs), 0 minors', 1],
    ['1 blocker (see notes; tests | logs), and 0 minors', 1],
    ['0 blockers (see notes; tests | logs) and 0 minors', 0],
    ['0 minors (see notes, tests, and logs), 0 blockers', 0],
    ['0 minors (see notes, 1 blocker', 1],
    ['Minors: 0 (see notes (and logs), Blockers: 1', 1],
    ['Summary: 0 minors (see notes, 1 blocker', 1],
    ['Minors: 0, Blockers: unknown', 1],
    ['Summary: 0 blockers, 0 minors', 0],
  ])) {
    it(`checks ${declaration} before automatic enrollment (autopilot ${autopilot})`, async () => {
      await using t = await createTestServices();
      const { ctx, p, head, finish, manual } = await enrollment(t, autopilot);
      const { reviews } = t.services;
      if (autopilot) {
        await reviews.tick();
      } else {
        await manual();
      }
      const review = await finish(
        autopilot
          ? `${declaration}\nVERDICT: APPROVED ${head}`
          : `APPROVED\nReviewed commit: ${head}\n${declaration}`,
        { baseCommit: head }
      );
      await reviews.tick();
      const requests = await t.services.kv.keys('merge.reviews');
      assert.equal(requests.length, count ? 0 : 1);
      await tick(ctx);
      const lane = await readLane(ctx, p);
      assert.deepEqual(
        lane.entries.map(entry => entry.review),
        count ? [] : [review.id]
      );
      assert.equal(
        review.metadata.verdict,
        count ? 'review failed' : 'APPROVED'
      );
    });
  }
}

it('asks nobody to land work the queue took, and keeps a newer review alert', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, head, finish } = await enrollment(t);
  const { reviews, eventsLog } = t.services;
  /** @returns The review states that still ask */
  const asking = async () => {
    await eventsLog.sweepAlerts();
    const open = await eventsLog.recent({ alerts: 'open' });
    return open.map(e => e.data.status);
  };
  await reviews.tick();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  const approved = await asking();
  assert.deepEqual(approved, ['approved']);
  await tick(ctx);
  const queued = await asking();
  assert.deepEqual(queued, []);
  const [past] = await eventsLog.recent({ alerts: 'history', limit: 1 });
  assert.equal(past.data.resolution, 'Joined the merge queue');

  t.clock.advance(1);
  await reviews.observe(p.id, 'topic', 'b'.repeat(40));
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  await prune(ctx, p, lane);
  assert.equal(lane.entries[0].id, work.id);
  assert.equal(lane.entries[0].state, 'retired');
  await saveLane(ctx, old, lane);
  const moved = await asking();
  assert.deepEqual(moved, ['superseded']);
});

it('keeps an approval open when the queue refuses the work', async () => {
  await using t = await createTestServices();
  const { ctx, p, head, finish } = await enrollment(t);
  const { reviews, eventsLog } = t.services;
  await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
  await reviews.tick();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  await tick(ctx);
  const lane = await readLane(ctx, p);
  assert.equal(lane.entries.length, 0);
  await eventsLog.sweepAlerts();
  const open = await eventsLog.recent({ alerts: 'open' });
  assert.deepEqual(
    open.map(e => [e.data.status, e.data.cta]),
    [['approved', 'Land']]
  );
});

/** @param {ModuleContext} ctx - Daemon
 * @returns {Promise<any[]>} The queues as owners read them */
const shown = async ctx => {
  const list = /** @type {any} */ (MERGE_ROUTES[0]).handler;
  return list(ctx);
};

/** Reviews one piece of work in any order. Its queue starts out manual.
 * @param {import('#test/types.d.ts').TestServices} t - Services */
async function reviewing(t) {
  const lab = await enrollment(t, false);
  const { ctx, p, work, head, input, actor, finish } = lab;
  const { queue } = t.services;
  const next = 'b'.repeat(40);
  /** @param {string} action - Owner's command
   * @param {string} [id] - Job or project */
  const act = (action, id = work.id) =>
    control(ctx, /** @type {any} */ ({ action, id }), 'owner', true);
  /** @param {string} [parentId] - Round */
  const start = (parentId = work.id) =>
    queue.enqueue({ ...input, kind: 'review', parentId }, actor);
  /** @param {boolean} approved - Verdict of the running review
   * @param {string} [id] - Its round */
  const verdict = (approved, id = work.id) =>
    finish(approved ? 'APPROVED' : 'CHANGES REQUESTED\nBLOCKER: Broken', {
      baseCommit: id === work.id ? head : next,
    });
  /** @param {string} [id] - Round */
  const approve = async (id = work.id) => {
    await start(id);
    return verdict(true, id);
  };
  /** @param {string} [id] - Round */
  const reject = async (id = work.id) => {
    await start(id);
    return verdict(false, id);
  };
  /** @returns {Promise<string>} A second round */
  const round = async () => {
    const fix = await queue.enqueue({ ...input, branch: 'topic-r1' }, actor);
    await finish('Done', { commit: next, pushed: true });
    return fix.id;
  };
  /** @param {(entries:any[])=>void} change - Edit of the stored queue */
  const edit = async change => {
    const old = await readLane(ctx, p);
    const lane = structuredClone(old);
    change(lane.entries);
    await saveLane(ctx, old, lane);
  };
  const notes = async () => {
    const queues = await shown(ctx);
    return queues.flatMap(q =>
      q.refused.map((/** @type {any} */ r) => [r.id, r.reason])
    );
  };
  await act('manual', p.id);
  return { ...lab, act, start, verdict, approve, reject, round, edit, notes };
}

const off = 'Enable automatic enrollment for this merge queue';
/** What owners read after one more pass.
 * @type {Record<string,(lab:Awaited<ReturnType<typeof reviewing>>,t:import('#test/types.d.ts').TestServices)=>Promise<string[][]>>} */
const refusals = {
  'manual queue': async ({ work, approve }) => {
    await approve();
    return [[work.id, off]];
  },
  superseded: async ({ p, work, input, actor, act, approve }, t) => {
    await act('automatic', p.id);
    await approve();
    await t.services.queue.enqueue({ ...input, branch: 'topic-r1' }, actor);
    return [[work.id, 'Superseded by another fix round']];
  },
  'newer review pending': async ({ p, work, act, approve, start }) => {
    await act('automatic', p.id);
    await approve();
    await start();
    return [[work.id, 'Latest review must approve this exact head']];
  },
  'newer review crashed': async ({ work, approve, start }, t) => {
    await approve();
    await start();
    const lease = await t.services.queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    await t.services.queue.fail(lease.id, lease.leaseToken, {
      error: 'crash',
      retryable: false,
    });
    return [[work.id, off]];
  },
  'reviewed for another project since': async (lab, t) => {
    await lab.approve();
    const other = await t.services.projects.create({
      name: 'other',
      sourceKind: 'git',
      source: 'https://example.org/other.git',
    });
    const { input, work, actor } = lab;
    await t.services.queue.enqueue(
      { ...input, project: other.id, kind: 'review', parentId: work.id },
      actor
    );
    await lab.verdict(false);
    return [[work.id, off]];
  },
  'approved again while waiting': async ({ work, act, approve }) => {
    await approve();
    await act('add');
    await approve();
    return [[work.id, off]];
  },
  'first round reviewed again after the second': async lab => {
    await lab.approve();
    await tick(lab.ctx);
    const fix = await lab.round();
    await lab.approve(fix);
    await tick(lab.ctx);
    await lab.approve();
    return [[fix, off]];
  },
  'queued by hand, then removed': async ({ ctx, act, approve }) => {
    await approve();
    await act('add');
    await tick(ctx);
    await act('remove');
    return [];
  },
  'landed, then approved again': async ({ act, approve, edit }) => {
    await approve();
    await act('add');
    await edit(([entry]) => {
      entry.state = 'landed';
    });
    await approve();
    return [];
  },
  'retired after its request came back': async lab => {
    await lab.act('automatic', lab.p.id);
    await lab.approve();
    await lab.act('add');
    await lab.edit(([entry]) => {
      entry.state = 'retired';
    });
    return [];
  },
  'second round queued from the first': async lab => {
    await lab.approve();
    await tick(lab.ctx);
    const fix = await lab.round();
    await lab.approve(fix);
    await lab.act('add');
    await lab.approve();
    await tick(lab.ctx);
    await lab.act('remove', fix);
    return [];
  },
  'rejected before the pass': async ({ approve, reject }) => {
    await approve();
    await reject();
    return [];
  },
  'rejected after the pass': async ({ ctx, approve, reject }) => {
    await approve();
    await tick(ctx);
    await reject();
    return [];
  },
  'third review running': async ({ approve, reject, start }) => {
    await approve();
    await reject();
    await start();
    return [];
  },
  'second round rejected': async ({ approve, reject, round }) => {
    await approve();
    const fix = await round();
    await reject(fix);
    return [];
  },
  'rejected by an older review that ran again': async (lab, t) => {
    const { queue } = t.services;
    const first = await lab.start();
    const lease = await queue.lease({ nodeId: 'node' });
    assert.ok(lease);
    await queue.fail(first.id, lease.leaseToken, {
      error: 'failed',
      retryable: false,
    });
    await lab.approve();
    await queue.retry(first.id, lab.actor);
    await lab.verdict(false);
    return [];
  },
  'merged on the host': async ({ work, approve }, t) => {
    await approve();
    await t.services.jobs.recordPullState(work.id, 1, 'merged');
    return [];
  },
  ...Object.fromEntries(
    ['landed', 'failed', 'waiting'].map(state => [
      `first round ${state}`,
      async lab => {
        await lab.approve();
        await lab.act('add');
        await lab.edit(entries => {
          entries[0].state = state;
          // It keeps the pass from retiring the first round.
          entries.push({ ...entries[0], id: 'j_x', state: 'unknown: verify' });
        });
        const fix = await lab.round();
        await lab.approve(fix);
        return [[fix, off]];
      },
    ])
  ),
  ...Object.fromEntries(
    [
      ['retired', 'Queue dependencies first'],
      ['removed', 'Already queued'],
    ].map(([state, reason]) => [
      `earlier approval ${state}`,
      async lab => {
        await lab.act('automatic', lab.p.id);
        await lab.approve();
        await lab.edit(entries =>
          entries.push({
            id: lab.work.id,
            head: lab.head,
            review: 'older',
            reviewedAt: 1,
            priority: 0,
            depends: ['j_gone'],
            state,
          })
        );
        return [[lab.work.id, reason]];
      },
    ])
  ),
};
for (const driver of DRIVERS) {
  for (const [name, prepare] of Object.entries(refusals)) {
    it(`tells owners why approved work is not queued: ${name} (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const lab = await reviewing(t);
      const expected = await prepare(lab, t);
      await tick(lab.ctx);
      const pending = await t.services.kv.keys('merge.reviews');
      assert.deepEqual(pending, []);
      const read = await lab.notes();
      assert.deepEqual(read, expected);
    });
  }

  for (const passes of [0, 1]) {
    it(`hides a refusal once a review after the loop requests changes (${passes} passes before, ${driver})`, async () => {
      await using t = await createTestServices({ driver });
      const { ctx, p, head, manual, finish } = await enrollment(t);
      const { reviews } = t.services;
      await control(ctx, { action: 'manual', id: p.id }, 'owner', true);
      await reviews.tick();
      await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
      await reviews.tick();
      if (passes) {
        await tick(ctx);
        const [queue] = await shown(ctx);
        assert.equal(queue.refused.length, 1);
      }
      await manual();
      await finish(`BLOCKER: Broken\nVERDICT: CHANGES REQUESTED ${head}`, {
        baseCommit: head,
      });
      await tick(ctx);
      const [queue] = await shown(ctx);
      assert.deepEqual(queue.refused, []);
    });
  }

  it(`drops a request whose review belongs to another project (${driver})`, async () => {
    await using t = await createTestServices({ driver });
    const { ctx, p, work, input, actor, act, approve, verdict, notes } =
      await reviewing(t);
    const { kv, projects, queue } = t.services;
    await act('automatic', p.id);
    for (const enabled of [false, true]) {
      const other = await projects.create({
        name: `other-${enabled}`,
        sourceKind: 'git',
        source: 'https://example.org/other.git',
        defaultBranch: 'main',
        pushBranches: true,
        providerOverrides: { mergeQueue: { enabled } },
      });
      await queue.enqueue(
        { ...input, project: other.id, kind: 'review', parentId: work.id },
        actor
      );
      await verdict(true);
      await tick(ctx);
      const pending = await kv.keys('merge.reviews');
      assert.deepEqual(pending, []);
      const read = await notes();
      assert.deepEqual(read, []);
    }
    const review = await approve();
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      [review.id]
    );
  });

  it(`goes on when a refusal cannot be read or written (${driver})`, async test => {
    await using t = await createTestServices({ driver });
    const { ctx, act, approve, reject } = await reviewing(t);
    const warn = test.mock.fn();
    ctx.log = /** @type {any} */ ({ warn });
    const { kv } = t.services;
    await approve();
    await tick(ctx);
    await t.store.run(
      "UPDATE kv SET value='{' WHERE namespace='merge.refused'"
    );
    await shown(ctx);
    assert.equal(warn.mock.callCount(), 1);
    await reject();
    const review = await approve();
    for (const name of /** @type {const} */ (['set', 'prune'])) {
      const real = /** @type {any} */ (kv[name]);
      test.mock.method(
        kv,
        name,
        /** @param {[string, ...any]} args - Namespace first */
        async (...args) => {
          assert.notEqual(args[0], 'merge.refused', name);
          return real(...args);
        }
      );
    }
    await tick(ctx);
    assert.equal(warn.mock.callCount(), 3);
    const pending = await kv.keys('merge.reviews');
    assert.deepEqual(pending, []);
    await act('add');
    const [queue] = await shown(ctx);
    assert.equal(queue.entries[0].review, review.id);
    assert.deepEqual(queue.refused, []);
  });
}

it('tells open pages about a refusal, and about nothing on a pass without one', async () => {
  await using t = await createTestServices();
  const { ctx, approve, notes } = await reviewing(t);
  await approve();
  const updates = t.eventsOf('merge.updated').length;
  await tick(ctx);
  assert.equal(t.eventsOf('merge.updated').length, updates + 1);
  const shownNow = await notes();
  assert.equal(shownNow.length, 1);
  await tick(ctx);
  assert.equal(t.eventsOf('merge.updated').length, updates + 1);
});

it('keeps no refusal of a project without a queue, and forgets old ones', async () => {
  await using t = await createTestServices();
  const { ctx, p, approve } = await reviewing(t);
  const { kv, projects } = t.services;
  await approve();
  await tick(ctx);
  const kept = await kv.keys('merge.refused');
  assert.equal(kept.length, 1);
  t.clock.advance(31 * 86400000);
  await projects.update(p.id, { providerOverrides: {} });
  await approve();
  await tick(ctx);
  const left = await kv.keys('merge.refused');
  assert.deepEqual(left, []);
});

it('enrolls the adopted retry even when the newer review finished at the same time', async () => {
  await using t = await createTestServices();
  const { ctx, p, work, head, actor, manual, finish } = await enrollment(t);
  const { queue, reviews, jobs } = t.services;
  const first = await manual();
  const lease = await queue.lease({ nodeId: 'node' });
  assert.ok(lease);
  await queue.fail(first.id, lease.leaseToken, {
    error: 'failed',
    retryable: false,
  });
  await manual();
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await queue.retry(first.id, actor);
  await reviews.tick();
  const adopted = await jobs.get(work.id);
  assert.equal(adopted.autopilot?.reviewId, first.id);
  await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
  await reviews.tick();
  await tick(ctx);
  await reviews.tick();
  await tick(ctx);
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(entry => entry.review),
    [first.id]
  );
});

for (const replacement of ['work', 'review']) {
  it(`discards automatic enrollment superseded by newer ${replacement}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, input, actor, finish } = await enrollment(t);
    const { queue, kv, reviews } = t.services;
    await reviews.tick();
    const review = await finish(`VERDICT: APPROVED ${head}`, {
      baseCommit: head,
    });
    await reviews.tick();
    const [key] = await kv.keys('merge.reviews');
    const request = await kv.get('merge.reviews', key);
    if (replacement === 'work') {
      const commit = 'b'.repeat(40);
      await queue.enqueue({ ...input, branch: 'topic-r1' }, actor);
      await finish('Done', { commit, pushed: true });
      await reviews.tick();
      await finish('APPROVED', { baseCommit: commit });
    } else {
      await queue.enqueue(
        { ...input, kind: 'review', parentId: work.id },
        actor
      );
      await finish(`VERDICT: APPROVED ${head}`, { baseCommit: head });
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(lane.entries, []);
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
    assert.deepEqual(request, {
      autopilot: true,
      project: p.id,
      id: work.id,
      head,
      review: review.id,
    });
    if (replacement === 'review') {
      await reviews.tick();
      await reviews.tick();
      await tick(ctx);
      const fresh = await readLane(ctx, p);
      const latest = await t.services.jobs.latestReview(work.id);
      assert.ok(latest && latest.id !== review.id);
      assert.deepEqual(
        fresh.entries.map(entry => entry.review),
        [latest.id]
      );
    }
  });
}

for (const scenario of ['pending', 'wrong SHA', 'unfinished review']) {
  it(`rechecks legacy merge enrollment (${scenario})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const queued = await manual();
    const wrongHead = scenario === 'wrong SHA';
    const baseCommit = wrongHead ? 'b'.repeat(40) : head;
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      '{}',
      queued.id,
    ]);
    const review = await finish('APPROVED', { baseCommit });
    const { kv } = t.services;
    const [key] = await kv.keys('merge.reviews');
    if (scenario !== 'unfinished review') {
      await kv.set('merge.reviews', key, { project: p.id, id: work.id });
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({
          baseCommit,
          mergeSource: review.metadata.mergeSource,
        }),
        review.id,
      ]);
    }
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      wrongHead ? [] : [review.id]
    );
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
  });
}

for (const scenario of [
  'matching',
  'superseded',
  'wrong SHA',
  'wrong source',
]) {
  it(`validates the review on a legacy enrollment without a SHA (${scenario})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t, false);
    const { kv } = t.services;
    const first = await manual();
    await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
      '{}',
      first.id,
    ]);
    const finished = await finish('APPROVED', {
      baseCommit: scenario === 'wrong SHA' ? 'b'.repeat(40) : head,
      ...(scenario === 'wrong source' && { mergeSource: 'different remote' }),
    });
    assert.equal(finished.metadata.reviewCommit, undefined);
    if (scenario === 'superseded') {
      await manual();
      await finish('APPROVED', { baseCommit: head });
    }
    const keys = await kv.keys('merge.reviews');
    for (const key of keys) {
      await kv.delete('merge.reviews', key);
    }
    await kv.set('merge.reviews', first.id, {
      project: p.id,
      id: work.id,
      review: first.id,
    });
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      scenario === 'matching' ? [first.id] : []
    );
    const remaining = await kv.keys('merge.reviews');
    assert.deepEqual(remaining, []);
  });
}

for (const wrongHead of [false, true]) {
  it(`checks a fresh manual approval after stopping autopilot (wrong SHA ${wrongHead})`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(
      t,
      true,
      true
    );
    await manual();
    const review = await finish('APPROVED', {
      baseCommit: wrongHead ? 'b'.repeat(40) : head,
    });
    const add = () =>
      control(ctx, { action: 'add', id: work.id }, 'owner', true);
    if (wrongHead) {
      await assert.rejects(add(), /exact head/);
    } else {
      await add();
      const lane = await readLane(ctx, p);
      assert.deepEqual(
        lane.entries.map(entry => entry.review),
        [review.id]
      );
    }
  });
}

for (const update of ['push', 'acknowledgement', 'pull request sync']) {
  it(`keeps an exact manual approval eligible after a job ${update}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish, actor } = await enrollment(
      t,
      true,
      false,
      update !== 'push'
    );
    const { jobs, reviews } = t.services;
    await reviews.stop(work.id);
    t.clock.advance(1);
    await manual();
    const review = await finish('APPROVED', { baseCommit: head });
    t.clock.advance(1);
    if (update === 'push') {
      const current = await jobs.get(work.id);
      await jobs.recordPush(current, null);
      await reviews.observe(p.id, String(current.branch), head);
    } else if (update === 'acknowledgement') {
      await jobs.ack([work.id], actor);
    } else {
      await jobs.recordPullState(work.id, 1, 'closed');
    }
    const updated = await jobs.get(work.id);
    assert.ok(updated.updatedAt > review.createdAt);
    await control(ctx, { action: 'add', id: work.id }, 'owner', true);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => entry.review),
      [review.id]
    );
  });
}

for (const status of ['stopped', 'blocked', 'superseded', 'stuck']) {
  for (const auditRetained of [true, false]) {
    it(`recovers a missing ${status} cutoff after acknowledgement (audit retained ${auditRetained})`, async () => {
      await using t = await createTestServices();
      const { ctx, p, work, head, manual, finish, actor } = await enrollment(t);
      const { jobs, audit } = t.services;
      t.clock.advance(1);
      const cutoff = t.clock.now();
      // Migration 041 has already run, but the older daemon writes no cutoff.
      await t.store.run(
        'UPDATE jobs SET review_status=?, updated_at=? WHERE id=?',
        [status, cutoff, work.id]
      );
      if (auditRetained) {
        await audit.record({
          actor: 'review-autopilot',
          via: 'daemon',
          action: 'review.transition',
          target: work.id,
          data: { status },
        });
      } else {
        await t.store.run(
          `INSERT INTO events (at, type, node_id, subject_kind, subject_id, data)
           VALUES (?, 'job.review', ?, 'job', ?, ?)`,
          [cutoff, t.nodeId, work.id, JSON.stringify({ status })]
        );
      }
      t.clock.advance(1);
      await manual();
      const review = await finish('APPROVED', { baseCommit: head });
      t.clock.advance(1);
      await jobs.ack([work.id], actor);
      const acknowledged = await jobs.get(work.id);
      assert.ok(acknowledged.updatedAt > review.createdAt);
      // Simulate the legacy completion path, which recorded no cutoff.
      await t.store.run('UPDATE jobs SET review_cutoff_at=NULL WHERE id=?', [
        work.id,
      ]);

      await control(ctx, { action: 'add', id: work.id }, 'owner', true);
      const lane = await readLane(ctx, p);
      assert.deepEqual(
        lane.entries.map(entry => entry.review),
        [review.id]
      );
      const recovered = await jobs.get(work.id);
      assert.equal(recovered.autopilot?.reviewCutoffAt, cutoff);
    });
  }
}

for (const terminal of ['stopped', 'blocked']) {
  it(`enrolls a fresh manual approval after the loop is ${terminal}`, async () => {
    await using t = await createTestServices();
    const { ctx, p, work, head, manual, finish } = await enrollment(t);
    const { projects, reviews, jobs, kv } = t.services;
    await projects.update(p.id, {
      providerOverrides: {
        mergeQueue: { enabled: true, queueReviewedWork: true },
        review: { autoFix: terminal !== 'blocked' },
      },
    });
    if (terminal === 'stopped') {
      await reviews.stop(work.id);
    } else {
      await reviews.tick();
      await finish(`BLOCKER: Broken save\nVERDICT: CHANGES REQUESTED ${head}`, {
        baseCommit: head,
      });
      await reviews.tick();
    }
    const root = await jobs.get(work.id);
    assert.equal(root.autopilot?.status, terminal);
    await manual();
    const review = await finish('APPROVED', { baseCommit: head });
    const requests = await kv.keys('merge.reviews');
    assert.deepEqual(requests, [`${review.finishedAt}-${review.id}`]);
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.deepEqual(
      lane.entries.map(entry => [entry.head, entry.review]),
      [[head, review.id]]
    );
    await manual();
    await assert.rejects(
      control(ctx, { action: 'add', id: work.id }, 'owner', true),
      /Latest review must approve this exact head/
    );
  });
}

it('retires approved reviews on every confirmed landing', async () => {
  for (const outcome of [
    undefined,
    'landed',
    'landed-descendant',
    'not-landed',
  ]) {
    await using t = await createTestServices();
    const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
    const old = {
      project: 'p',
      key: 'k',
      terms: 't',
      name: 'project',
      base: 'main',
      paused: false,
      entries: [],
    };
    const landed = outcome !== 'not-landed';
    const entry = {
      id: 'work',
      priority: 0,
      review: 'review',
      head: 'head',
      reviewedAt: 1,
      depends: [],
      state: landed ? 'landed' : 'unknown: verify',
    };
    await saveOutcome(
      ctx,
      old,
      { ...old, entries: [entry] },
      { entries: [entry], outcome }
    );
    const recoveries = t
      .eventsOf('alert')
      .filter(e => e.data.resolves === 'review.autopilot');
    assert.deepEqual(
      recoveries.map(e => e.subjectId),
      landed ? ['work'] : []
    );
  }
});

it('lands a manually reviewed job that was queued without a branch', async () => {
  await using t = await createTestServices();
  await addOwner(t, 'owner');
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...t,
      isLeader: () => true,
      verifyLeader: async () => true,
      log: console,
    })
  );
  const { source, run, head, base } = await repository(t.paths.home);
  const { projects, queue } = t.services;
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
        checks: [['npm', 'test']],
      },
    },
  });
  const mergeSource = createHash('sha256').update(source).digest('hex');
  const input = { project: p.id, title: 'work', prompt: 'test' };
  const work = await queue.enqueue(input, { by: 'test' });
  assert.equal(work.branch, null);
  await run('push', source, `${head}:refs/heads/vespiary/${work.id}`);
  /** @param {string} resultSummary - Outcome
   * @param {object} metadata - Executor evidence */
  async function finish(resultSummary, metadata) {
    const leased = await queue.lease({ nodeId: 'node' });
    assert.ok(leased);
    await queue.complete(leased.id, leased.leaseToken, {
      resultSummary,
      metadata: { mergeSource, ...metadata },
    });
  }
  await finish('Done', { commit: head, baseCommit: base, pushed: true });
  await queue.enqueue(
    { ...input, kind: 'review', mode: 'ro', parentId: work.id },
    { by: 'test' }
  );
  await finish('APPROVED', { baseCommit: head });
  await control(ctx, { action: 'add', id: work.id }, 'agent', false);
  await tick(ctx);
  let lane = await readLane(ctx, p);
  assert.equal(lane.entries[0]?.state, 'checking', lane.entries[0]?.reason);
  assert.equal(lane.entries[0].integration, undefined);
  for (const baseCommit of [head, base]) {
    await finish('', { baseCommit, mergeReport: [`1-${'a'.repeat(64)}`] });
    await tick(ctx);
  }
  lane = await readLane(ctx, p);
  assert.equal(lane.entries[0]?.state, 'needs decision');
  await control(
    ctx,
    { action: 'approve', id: work.id, candidate: head, expected: base },
    'person:owner',
    true
  );
  await tick(ctx);
  await processProject(ctx, p, 'main');
  lane = await readLane(ctx, p);
  assert.equal(lane.entries[0]?.state, 'landed', lane.entries[0]?.reason);
  const tip = await run('rev-parse', 'main');
  assert.equal(tip, head);
});

it('preserves both SSH signatures and IDs on a direct fast-forward', async () => {
  await using t = await createTestServices();
  const { run, base, source } = await repository(t.paths.home);
  const { privateKey, publicKey } = await generateSshKey(keyTools(), 'test');
  const key = join(t.paths.home, 'test-key');
  await writeFile(key, privateKey, { mode: 0o600 });
  const tree = await run('rev-parse', `${base}^{tree}`);
  /** @param {string} parent - Prior commit */
  const sign = parent =>
    run(
      '-c',
      'gpg.format=ssh',
      '-c',
      `user.signingkey=${key}`,
      'commit-tree',
      '-S',
      tree,
      '-p',
      parent,
      '-m',
      'signed'
    );
  const first = await sign(base);
  const head = await sign(first);
  await run('branch', '-f', 'topic', head);
  const cwd = join(t.paths.home, 'direct');
  await mkdir(cwd);
  const result = await fastForward(
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: t.paths.home,
        TMPDIR: t.paths.home,
      },
    },
    {
      source,
      base: 'main',
      branch: 'topic',
      expected: base,
      head,
      reviewed: head,
      reviewedBase: base,
      method: 'direct',
      verify: true,
      publicKey,
    },
    async () => {}
  );
  assert.equal(result?.confirmed, true);
  const landed = await run('rev-list', `${base}..main`);
  assert.equal(landed, `${head}\n${first}`);
});
