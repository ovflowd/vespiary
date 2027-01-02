import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { follower } from '../batch.mjs';
import { pathFootprint } from '../containment.mjs';
import { control } from '../control.mjs';
import { lanes, nextEntry } from '../merge.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import { checks, policy } from './batch-lab.mjs';
import {
  entriesOf,
  filesAt,
  lab,
  settle,
  subjects,
  submitAll,
} from './queue-lab.mjs';

const failed = `1-${'b'.repeat(64)}`;

for (const mergeMethod of ['squash', 'rebase', 'keep']) {
  it(`checks a batch once and lands every member with its own commit (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...policy, mergeMethod });
    /** @type {string[]} */
    const tested = [];
    repo.hooks.check = async ref => {
      tested.push(ref);
      return 'ok';
    };
    const ids = await submitAll(repo, ['a', 'b', 'c']);
    await settle(repo);
    const entries = await entriesOf(repo);
    const [a, b, c] = ['a', 'b', 'c'].map(name => entries.get(ids[name]));
    assert.deepEqual(
      [a, b, c].map(e => e?.state),
      ['landed', 'landed', 'landed'],
      a?.reason
    );
    const tip = await repo.run('rev-parse', 'main');
    assert.deepEqual(tested, [tip]);
    assert.equal(tip, c?.candidate);
    assert.equal(b?.base, a?.candidate);
    assert.equal(c?.base, b?.candidate);
    for (const [name, entry] of Object.entries({ a, b, c })) {
      const added = await repo.run(
        'diff',
        '--name-only',
        String(entry?.base),
        String(entry?.candidate)
      );
      assert.equal(added, name);
      const trailer = await repo.run(
        'log',
        '-1',
        '--format=%(trailers:key=Vespiary-Job,valueonly)',
        String(entry?.candidate)
      );
      assert.equal(trailer.trim(), name);
    }
    const audits = await t.services.audit.list({ action: 'merge.landed' });
    assert.deepEqual(
      audits.map(row => row.target).toSorted(),
      Object.values(ids).toSorted()
    );
    assert.deepEqual(audits[0].data.batch, Object.values(ids));
  });
}

it('records the issue outcome and clears the approval alert of every member', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const ids = await submitAll(repo, ['a', 'b']);
  /** @type {string[]} */
  const staged = [];
  const { issues } = t.services;
  const stage = issues.stageOutcome;
  issues.stageOutcome = async (job, kind, outcome) => {
    if (kind === 'landing') {
      staged.push(`${job.id} ${/** @type {any} */ (outcome).commit}`);
    }
    return stage(job, kind, outcome);
  };
  await settle(repo);
  const entries = await entriesOf(repo);
  assert.deepEqual(
    staged,
    Object.values(ids).map(id => `${id} ${entries.get(id)?.candidate}`)
  );
  const cleared = t
    .eventsOf('alert')
    .filter(e => e.data.resolves === 'review.autopilot')
    .map(e => e.data.jobId);
  assert.deepEqual(cleared, Object.values(ids));
});

for (const bad of ['a', 'b', 'c', 'd']) {
  it(`lands the good members and returns only the bad one (${bad})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    repo.hooks.check = async ref => {
      const files = await filesAt(repo, ref);
      return files.includes(bad) ? failed : 'ok';
    };
    const names = ['a', 'b', 'c', 'd'];
    const ids = await submitAll(repo, names);
    await settle(repo);
    const entries = await entriesOf(repo);
    for (const name of names) {
      const entry = entries.get(ids[name]);
      assert.equal(
        entry?.state,
        name === bad ? 'failed' : 'landed',
        `${name} ${entry?.reason}`
      );
    }
    assert.match(
      String(entries.get(ids[bad])?.reason),
      /New failures in checks 1/
    );
    const files = await filesAt(repo, 'main');
    assert.deepEqual(
      files,
      [...names.filter(name => name !== bad), 'target'].toSorted()
    );
    const log = await repo.history();
    assert.doesNotMatch(log, new RegExp(`^commit ${bad}$`, 'm'));
  });
}

it('blames a member whose commit cannot run the checks at all', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  repo.hooks.check = async ref => {
    const files = await filesAt(repo, ref);
    return files.includes('b') ? undefined : 'ok';
  };
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  await settle(repo);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.state, 'landed');
  assert.equal(entries.get(ids.b)?.state, 'failed');
  assert.match(String(entries.get(ids.b)?.reason), /Setup failed/);
  assert.equal(entries.get(ids.c)?.state, 'landed');
});

it('charges a failure that looks like a network error to its own member', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  repo.hooks.crash = 'setup command failed (1): connect ETIMEDOUT 10.0.0.1:443';
  repo.hooks.check = async ref => {
    const files = await filesAt(repo, ref);
    return files.includes('c') ? undefined : 'ok';
  };
  const ids = await submitAll(repo, ['a', 'b', 'c', 'd']);
  await settle(repo, async () => {
    t.clock.advance(125000);
    return false;
  });
  const entries = await entriesOf(repo);
  for (const name of ['a', 'b', 'd']) {
    const entry = entries.get(ids[name]);
    assert.equal(entry?.state, 'landed', `${name} ${entry?.reason}`);
    assert.equal(entry.transportRetries, undefined);
  }
  const c = entries.get(ids.c);
  assert.equal(c?.state, 'failed');
  assert.equal(c.cause, 'retry-limit');
  assert.match(String(c.reason), /ETIMEDOUT/);
});

it('leaves conflicting work out and integrates it after the batch', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const ids = await submitAll(repo, ['a', 'b', 'c'], {
    a: { shared: 'from a\n' },
    b: { shared: 'from b\n' },
  });
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.a)?.state === 'landed';
  });
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.c)?.state, 'landed');
  assert.equal(entries.get(ids.b)?.state, 'waiting');
  assert.equal(entries.get(ids.b)?.repair, undefined);
  await settle(repo);
  const later = await entriesOf(repo);
  // Alone on the real target, the conflict goes through the usual repair.
  assert.ok(later.get(ids.b)?.repair, later.get(ids.b)?.reason);
});

it('pauses on a failing base without blaming a member', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, pauseOnRedBase: true });
  repo.hooks.check = async () => failed;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo);
  const lane = await readLane(repo.ctx, repo.p);
  assert.equal(lane.paused, true);
  assert.deepEqual(
    lane.entries.map(e => [e.id, e.state, e.solo]),
    Object.values(ids).map(id => [id, 'waiting', undefined])
  );
  // Nothing failed, so the queue itself reports why it stopped.
  assert.equal(lane.pauseReason, 'Base checks failed');
  const [first] = summary(lane, t.clock.now());
  assert.equal(first.status, 'Blocked · paused: Base checks failed');
  const alerts = () => t.eventsOf('alert').map(e => e.data);
  const [alert, ...others] = alerts();
  assert.equal(alert.kind, 'merge.paused');
  assert.match(String(alert.text), /Base checks failed\. Fix the cause, then/);
  assert.deepEqual(others, []);
  assert.equal(lane.stoppedItself, true);
  repo.hooks.check = async () => 'ok';
  const { ctx, p } = repo;
  // From here on it is somebody's own pause, which also stops CI repairs.
  await control(ctx, { action: 'pause', id: p.id }, 'operator', true);
  const asked = await readLane(ctx, p);
  assert.deepEqual([asked.paused, asked.stoppedItself], [true, undefined]);
  await control(ctx, { action: 'resume', id: p.id }, 'operator', true);
  assert.equal(alerts()[1].resolves, 'merge.paused');
  await settle(repo);
  const later = await readLane(ctx, p);
  assert.equal(later.pauseReason, undefined);
  assert.deepEqual(
    later.entries.map(e => e.state),
    ['landed', 'landed']
  );
});

it('blames the target for failures it already has', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, allowBaselineFailures: false });
  repo.hooks.check = async () => failed;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo);
  const entries = await entriesOf(repo);
  for (const id of Object.values(ids)) {
    const entry = entries.get(id);
    assert.equal(entry?.state, 'failed');
    assert.match(String(entry.reason), /The target itself fails checks 1/);
  }
});

it('does not hold the first entry back for work that conflicts with it', async () => {
  await using t = await createTestServices();
  const names = Array.from({ length: 9 }, (_, i) => `w${i}`);
  const repo = await lab(t, { ...policy, batchSize: 3 });
  /** @type {Record<string,Record<string,string>>} */
  const files = {};
  for (const name of names) {
    files[name] = { shared: `from ${name}\n` };
  }
  const ids = await submitAll(repo, names, files);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return Boolean(entries.get(ids.w0)?.checks?.length);
  });
  // Only as many as a batch can hold are tried, and none needs a job.
  const entries = await entriesOf(repo);
  const tried = [...entries.values()].filter(e => e.deferred);
  assert.equal(tried.length, 3);
  const rows = await t.store.all(
    "SELECT title FROM jobs WHERE title LIKE 'Integrate%'"
  );
  assert.deepEqual(
    rows.map(row => row.title),
    [`Integrate ${ids.w0}`]
  );
});

it('asks about a change the target took back without holding up its batch', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, conflicts: false });
  const { work, commit, publish, submit, review } = repo;
  const start = await commit('start', { start: 'start\n' });
  await publish('HEAD');
  await work('switch', '-qC', 'one', start);
  const prefix = await commit('x', { x: 'x\n' });
  await commit('y', { y: 'y\n' });
  const one = await submit(start);
  await work('switch', '-qC', 'two', start);
  await commit('z', { z: 'z\n' });
  const two = await submit(start);
  await work('switch', '-qC', 'target', prefix);
  await work('revert', '--no-edit', prefix);
  await publish('HEAD');
  await review(two);
  await review(one);
  await settle(repo);
  const files = await filesAt(repo, 'main');
  assert.deepEqual(files, ['start', 'z']);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(two.id)?.state, 'landed');
  const asked = entries.get(one.id);
  assert.equal(asked?.state, 'failed');
  assert.match(
    String(asked?.reason),
    /differs from the reviewed change in x\./
  );
});

it('tests the rest again after a member leaves', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, approvalMode: 'per-entry' });
  const { ctx } = repo;
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return Object.values(ids).every(
      id => entries.get(id)?.state === 'needs decision'
    );
  });
  const ready = await entriesOf(repo);
  const a = ready.get(ids.a);
  assert.ok(a);
  await control(
    ctx,
    { action: 'approve', id: a.id, expected: a.base, candidate: a.candidate },
    'person:operator',
    true
  );
  const waiting = await entriesOf(repo);
  assert.equal(waiting.get(ids.a)?.state, 'approved');
  await control(ctx, { action: 'remove', id: ids.b }, 'operator', true);
  const left = await entriesOf(repo);
  assert.equal(left.get(ids.a)?.approved, undefined);
  assert.equal(left.get(ids.a)?.decisionRef, undefined);
  assert.deepEqual(left.get(ids.a)?.batch?.ids, [ids.a]);
  assert.equal(left.get(ids.c)?.state, 'waiting');
  assert.equal(left.get(ids.c)?.candidate, undefined);
  const main = await subjects(repo);
  assert.equal(main.at(-1), 'target');
});

it('lands the approved member of a batch without the one that waits', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, approvalMode: 'per-entry' });
  const { ctx } = repo;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return Boolean(entries.get(ids.b)?.decisionRef);
  });
  const tested = await entriesOf(repo);
  const a = tested.get(ids.a);
  assert.ok(a);
  const approval = await t.services.approvals.get(String(a.decisionRef));
  assert.match(JSON.stringify(approval), /lands together with/);
  await control(
    ctx,
    { action: 'approve', id: a.id, expected: a.base, candidate: a.candidate },
    'person:operator',
    true
  );
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.a)?.state === 'landed';
  });
  const main = await subjects(repo);
  assert.equal(main.at(-1), 'a');
  const left = await entriesOf(repo);
  assert.equal(left.get(ids.b)?.state, 'needs decision');
});

it('does not hold granted work back for work that needs a decision', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  // The grant does not cover work its own owner requested.
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  const b = lane.entries.find(e => e.id === ids.b);
  assert.ok(b);
  b.requester = 'operator';
  await saveLane(ctx, old, lane);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return entries.get(ids.b)?.state === 'needs decision';
  });
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.state, 'landed');
  assert.equal(entries.get(ids.c)?.state, 'landed');
  assert.equal(entries.get(ids.b)?.batch, undefined);
});

it('waits for more work before it runs the checks', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, batchWaitSeconds: 60 });
  const { ctx, p, serve } = repo;
  const ids = await submitAll(repo, ['a']);
  for (let i = 0; i < 3; i++) {
    await processProject(ctx, p);
    await serve();
  }
  const collecting = await entriesOf(repo);
  assert.ok(collecting.get(ids.a)?.batch);
  assert.deepEqual(collecting.get(ids.a)?.checks, []);
  t.clock.advance(60000);
  await processProject(ctx, p);
  const alone = await entriesOf(repo);
  assert.equal(alone.get(ids.a)?.batch, undefined);
  assert.equal(alone.get(ids.a)?.checks?.length, 1);
  await settle(repo);
  const main = await subjects(repo);
  assert.equal(main.at(-1), 'a');
});

it('never batches with the default size', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { checks });
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    const states = Object.values(ids).map(id => entries.get(id));
    assert.ok(states.every(e => !e?.batch && !e?.leader));
    return states.every(e => e?.state === 'landed');
  });
});

it('shows which entries land together', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo, async () => {
    const entries = await entriesOf(repo);
    return Boolean(entries.get(ids.a)?.batch?.probe);
  });
  const lane = await readLane(ctx, p);
  const rows = summary(lane, t.clock.now());
  assert.deepEqual(
    rows.map(e => [e.category, e.batchWith, e.queuedBehind]),
    [
      ['Landing', [ids.b], 0],
      ['Landing', [ids.a], 0],
    ]
  );
  assert.match(rows[0].status, /checking · batch 1 of 2/);
  assert.match(rows[1].status, /checking · batch 2 of 2/);
});

it('compares all members while respecting priority, retries and unknown paths', () => {
  const first = {
    id: 'a',
    head: 'a',
    reviewedAt: 0,
    review: 'review',
    priority: 1,
    depends: [],
    state: 'waiting',
    ...pathFootprint(['one']),
  };
  const second = { ...first, id: 'b', ...pathFootprint(['two']) };
  const next = { ...second, id: 'c' };
  const other = { ...first, id: 'd', ...pathFootprint(['three']) };
  const units = [first, second];
  const ready = Boolean;
  assert.equal(follower([next, other], ready, units), other);
  assert.equal(follower([next, { ...other, priority: 0 }], ready, units), next);
  assert.equal(
    follower([next, other], item => item !== other, units),
    next
  );
  const retry = { ...next, attempt: 1 };
  assert.equal(follower([retry, other], ready, units), retry);
  const unknown = { ...next, pathKeys: undefined };
  assert.equal(follower([unknown, other], ready, units), unknown);
  const legacy = { ...next, ancestorKeys: undefined };
  assert.equal(follower([legacy, other], ready, units), legacy);
});

for (const [memberPath, nextPath, overlaps] of /** @type {const} */ ([
  ['dir/nested/file', 'dir/nested/file', true],
  ['dir', 'dir/nested/file', true],
  ['dir/nested/file', 'dir', true],
  ['dir/one', 'dir/two', false],
  ['dir', 'directory/file', false],
])) {
  it(`chooses a follower for paths ${memberPath} and ${nextPath}`, () => {
    const member = {
      id: 'member',
      head: 'a',
      reviewedAt: 0,
      review: 'review',
      priority: 1,
      depends: [],
      state: 'checking',
      ...pathFootprint([memberPath]),
    };
    const next = {
      ...member,
      id: 'next',
      state: 'waiting',
      ...pathFootprint([nextPath]),
    };
    const independent = {
      ...next,
      id: 'independent',
      ...pathFootprint(['other']),
    };
    assert.equal(
      follower([next, independent], Boolean, [member]),
      overlaps ? independent : next
    );
  });
}

for (const batchSize of [1, 2]) {
  it(`shows dispatch positions at batch size ${batchSize}`, () => {
    const first = {
      id: 'first',
      head: 'a',
      reviewedAt: 0,
      review: 'review',
      priority: 0,
      depends: [],
      state: 'waiting',
      ...pathFootprint(['dir/one']),
    };
    const front = { ...first, id: 'front', state: 'checking' };
    const next = { ...first, id: 'next' };
    const member = { ...front, id: 'member', stackedOn: front.id };
    const lane = {
      name: 'demo',
      key: 'demo',
      terms: 'terms',
      project: 'demo',
      base: 'main',
      paused: false,
      entries:
        batchSize === 1
          ? [first, next, front, member]
          : [
              first,
              next,
              { ...front, batch: { ids: [front.id, member.id], opened: 0 } },
              { ...member, leader: front.id },
            ],
    };

    assert.equal(nextEntry(lane)?.id, front.id);
    const rows = summary(lane, 0);
    assert.deepEqual(
      rows.map(e => [e.id, e.queuedBehind]),
      [
        [first.id, batchSize === 1 ? 2 : 1],
        [next.id, batchSize === 1 ? 3 : 2],
        [front.id, 0],
        [member.id, batchSize === 1 ? 1 : 0],
      ]
    );
    assert.match(rows[2].status, /^In progress · checking/);
    for (const row of rows) {
      assert.equal(Object.hasOwn(row, 'pathKeys'), false);
      assert.equal(Object.hasOwn(row, 'ancestorKeys'), false);
    }
  });
}

for (const batchSize of [1, 2]) {
  it(`shows the next dispatch past a missing required check at batch size ${batchSize}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      ...policy,
      batchSize,
      preparationConcurrency: 2,
      waitForRequiredCI: true,
    });
    const ids = await submitAll(repo, ['a', 'b', 'd'], {
      a: { shared: 'first\n' },
      b: { shared: 'second\n' },
    });
    repo.ctx.requiredChecks =
      async () => async (sha, _named, _selected, options) => {
        const files = await filesAt(repo, sha);
        if (!files.includes('d')) {
          return true;
        }
        options?.observe?.({
          missing: [{ context: 'build', app_id: null }],
          reported: [{ context: 'test', app_id: null }],
          any: true,
        });
        return false;
      };
    const held = batchSize === 1 ? ids.d : ids.a;
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return entries.get(held)?.checksWait?.missingAt !== undefined;
    });
    const stored = await entriesOf(repo);
    const before = Object.fromEntries(stored);
    assert.equal(before[held].state, 'checking');
    assert.equal(before[ids.b].state, 'waiting');
    if (batchSize === 1) {
      assert.equal(before[ids.a].state, 'landed');
      assert.equal(before[ids.d].base, before[ids.a].candidate);
    } else {
      assert.deepEqual(before[held].batch?.ids, [ids.a, ids.d]);
    }

    const [view] = await lanes(repo.ctx);
    const next = view.entries.find(e => e.id === ids.b);
    assert.equal(next?.queuedBehind, 0);
    assert.equal(next?.status, 'Next up');
    assert.equal(view.front?.id, ids.b);
    const blocked = view.entries.find(e => e.id === held);
    assert.match(blocked?.status ?? '', /^Blocked · /);
    if (batchSize === 2) {
      assert.equal(
        view.entries.find(e => e.id === ids.d)?.queuedBehind,
        blocked?.queuedBehind
      );
    }
    const afterView = await entriesOf(repo);
    assert.deepEqual(afterView, stored);

    await processProject(repo.ctx, repo.p);
    const after = await entriesOf(repo);
    assert.equal(after.get(ids.b)?.state, 'rebasing');
    assert.equal(after.get(held)?.state, 'checking');
  });
}

for (const batchSize of [1, 2]) {
  it(`prepares independent work before overlapping followers at batch size ${batchSize}`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, {
      ...policy,
      batchSize,
      preparationConcurrency: 2,
    });
    const ids = await submitAll(repo, ['a', 'b', 'c', 'd'], {
      a: { shared: 'first\n' },
      b: { shared: 'second\n' },
      c: { shared: 'third\n' },
    });
    await settle(repo, async () => {
      const entries = await entriesOf(repo);
      return Boolean(entries.get(ids.a)?.checks?.length);
    });
    const entries = await entriesOf(repo);
    assert.equal(entries.get(ids.d)?.stackedOn, ids.a);
    assert.equal(entries.get(ids.b)?.deferred, undefined);
    assert.equal(entries.get(ids.c)?.deferred, undefined);
    await settle(repo, async () => {
      const current = await entriesOf(repo);
      return current.get(ids.d)?.state === 'landed';
    });
    const landed = await entriesOf(repo);
    assert.equal(landed.get(ids.a)?.state, 'landed');
    assert.equal(landed.get(ids.d)?.base, landed.get(ids.a)?.candidate);
    assert.equal(
      landed.get(ids.d)?.leader,
      batchSize === 2 ? ids.a : undefined
    );
  });
}
