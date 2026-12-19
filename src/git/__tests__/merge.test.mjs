import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { git } from '#executor/git.mjs';
import { createTestServices } from '#test/services.mjs';

import { regressions } from '../evidence.mjs';
import { fastForward } from '../fast-forward.mjs';
import { approver } from '../land.mjs';
import { control, controls, nextEntry, readLane, saveLane } from '../merge.mjs';
import { processProject, tick } from '../processor.mjs';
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
  assert.equal(approver(lane, dependent, 19), 'owner');
  assert.equal(approver(lane, dependent, 20), undefined);
  delete lane.grant;
  assert.equal(approver(lane, dependent, 15), undefined);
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

/** @param {string} home - Scratch directory */
async function repository(home) {
  const cwd = join(home, 'remote.git');
  await mkdir(cwd);
  /** @param {string[]} args - Git arguments */
  const run = async (...args) => {
    const out = await git(args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        // The competing commit contains 401, which can look like an HTTP error.
        GIT_AUTHOR_DATE: '1700000044 +0000',
        GIT_COMMITTER_DATE: '1700000044 +0000',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 't@example.org',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 't@example.org',
      },
    });
    return out.trim();
  };
  await run('init', '--bare', '-b', 'main');
  const tree = await run('hash-object', '-t', 'tree', '-w', '/dev/null');
  const base = await run('commit-tree', tree, '-m', 'base');
  const head = await run('commit-tree', tree, '-p', base, '-m', 'integration');
  const moved = await run('commit-tree', tree, '-p', base, '-m', 'other');
  await run('push', cwd, `${base}:refs/heads/main`, `${head}:refs/heads/topic`);
  return { source: `file://${cwd}`, run, head, base, moved };
}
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
          }
          return true;
        },
        log: console,
      })
    );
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
    const job = await queue.enqueue(input, { by: 'test' });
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
    await finish('Done', { commit: head, pushed: true });
    const review = await queue.enqueue(
      { ...input, parentId: id, kind: 'review', mode: 'ro' },
      { by: 'test' }
    );
    assert.equal(review.baseRef, head);
    await finish('APPROVED', { baseCommit: head });
    await tick(ctx);
    const lane = await readLane(ctx, p);
    assert.equal(lane.entries[0]?.state, 'rebasing', lane.entries[0]?.reason);
    await finish('INTEGRATED', {
      baseCommit: base,
      committed: true,
      pushed: true,
      commits: 1,
      mergeBranch: 'topic',
      commit: head,
    });
    await tick(ctx);
    await finish('', {
      baseCommit: base,
      mergeReport: [`1-${'a'.repeat(64)}`],
    });
    await finish('', {
      baseCommit: head,
      mergeReport: [`1-${(scenario === 'failure' ? 'b' : 'a').repeat(64)}`],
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
      control(ctx, { ...approve, candidate: base }, 'owner', true)
    );
    await assert.rejects(control(ctx, approve, 'test', true));
    await assert.rejects(
      control(ctx, { ...approve, expected: head }, 'owner', true)
    );
    await control(ctx, approve, 'owner', true);
    await tick(ctx);
    const dependent = await queue.enqueue(input, { by: 'test' });
    await finish('Done', { commit: moved, pushed: true });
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
      ['lease', 1],
      ['postmove', 0],
      ['exit255', 255],
    ]).get(scenario);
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
    if (scenario === 'exit1') {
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
    if (['unknown', 'uncertain'].includes(scenario)) {
      await verifyOutcome();
      return;
    }
    /** Check recovery against the actual remote history. */
    async function verifyOutcome() {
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
        await saveLane(ctx, final, legacy);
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
        assert.equal(events[0].data.approver, 'owner');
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
    assert.equal(sha, scenario === 'diverge' ? moved : base);
    assert.equal(final.entries[0].approved, undefined);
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
  const source = 'https://example.org/repo.git';
  const p = await projects.create({
    name: 'demo',
    sourceKind: 'git',
    source,
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { land: { enabled: true } },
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
