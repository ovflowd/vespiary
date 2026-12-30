import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { invalid, unavailable } from '#core/errors.mjs';
import { createTestServices } from '#test/services.mjs';

import { control } from '../control.mjs';
import { discover } from '../enrollment.mjs';
import { processProject } from '../processor.mjs';
import { readLane, saveLane } from '../state.mjs';
import { summary } from '../summary.mjs';
import {
  entriesOf,
  filesAt,
  lab,
  settle,
  subjects,
  submitAll,
} from './queue-lab.mjs';

/** @import {Lab} from './queue-lab.mjs' */

const checks = [['npm', 'test']];
const failed = `1-${'b'.repeat(64)}`;
const policy = { checks, batchSize: 4, batchWaitSeconds: 0 };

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

for (const scenario of ['crash', 'edit', 'moved target']) {
  it(`never strands a member whose earlier integration still runs (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    const { ctx, p, queue, serve, release, work, commit, publish } = repo;
    const ids = await submitAll(repo, ['a', 'b']);
    /**
     * @param {{title:string}} job - Queued worker
     * @returns {boolean}
     */
    const hold = job => job.title === `Integrate ${ids.b}`;
    await processProject(ctx, p);
    await serve();
    await processProject(ctx, p);
    const { enqueue } = queue;
    if (scenario !== 'moved target') {
      // The integration of b is queued, but its lane never gets saved.
      queue.enqueue = async (...args) => {
        const job = await enqueue(...args);
        if (hold(job)) {
          if (scenario === 'crash') {
            throw new Error('Process stopped');
          }
          await control(
            ctx,
            { action: 'priority', id: ids.b, priority: 1 },
            'owner',
            true
          );
        }
        return job;
      };
      const { kv } = t.services;
      const write = kv.compareAndSet;
      if (scenario === 'crash') {
        kv.compareAndSet = async (namespace, ...args) => {
          if (namespace === 'merge.queue') {
            throw new Error('Process stopped');
          }
          return write(namespace, ...args);
        };
      }
      await assert.rejects(processProject(ctx, p), /stopped|Queue changed/);
      queue.enqueue = enqueue;
      kv.compareAndSet = write;
    } else {
      await processProject(ctx, p);
    }
    await serve(undefined, hold);
    if (scenario === 'moved target') {
      await work('fetch', '-q', 'origin');
      await work('switch', '-qC', 'moved', 'origin/main');
      await commit('moved', { moved: 'x\n' });
      await publish('HEAD');
    }
    for (let i = 0; i < 6; i++) {
      await processProject(ctx, p);
      t.clock.advance(6000);
      await serve(undefined, hold);
      const entries = await entriesOf(repo);
      const b = entries.get(ids.b);
      assert.ok(b?.state !== 'waiting' || !b.leader, 'waits as a member');
    }
    await release();
    await settle(repo);
    const entries = await entriesOf(repo);
    assert.equal(entries.get(ids.a)?.state, 'landed');
    assert.equal(entries.get(ids.b)?.state, 'landed');
    const checked = await t.store.all(
      "SELECT title FROM jobs WHERE title = 'Check undefined'"
    );
    assert.deepEqual(checked, [], 'checked a member without a candidate');
  });
}

it('frees a waiting entry that still names a leader', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a', 'b']);
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  Object.assign(lane.entries[1], {
    leader: ids.a,
    stackedOn: ids.a,
    base: lane.entries[0].head,
  });
  await saveLane(ctx, old, lane);
  await settle(repo);
  const main = await subjects(repo);
  assert.deepEqual(main.slice(-2), ['a', 'b']);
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

/** @param {Lab} repo - Fixture
 * @param {Record<string,string>} ids - Members
 * @returns {() => Promise<boolean>}
 */
const landing = (repo, ids) => async () => {
  const entries = await entriesOf(repo);
  return Object.values(ids).every(id => entries.get(id)?.state === 'landing');
};

for (const mergeMethod of ['squash', 'rebase', 'keep']) {
  it(`never records a member that the candidate omits (${mergeMethod})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, { ...policy, mergeMethod });
    const ids = await submitAll(repo, ['a', 'b']);
    await settle(repo, landing(repo, ids));
    const before = await repo.run('rev-parse', 'main');
    // Everything vouches for a commit that lacks the change of b.
    const old = await readLane(repo.ctx, repo.p);
    const lane = structuredClone(old);
    const [a, b] = Object.values(ids).map(id => {
      const entry = lane.entries.find(e => e.id === id);
      assert.ok(entry);
      return entry;
    });
    const parents = ['-p', String(a.candidate)];
    if (mergeMethod === 'keep') {
      parents.push('-p', b.head);
    }
    const hollow = await repo.run(
      'commit-tree',
      `${a.candidate}^{tree}`,
      ...parents,
      '-m',
      'b'
    );
    await repo.run('branch', '-f', String(b.branch), hollow);
    const integration = await repo.jobs.get(String(b.integration));
    const check = await repo.jobs.get(String(a.checks?.at(-1)));
    for (const [job, patch] of /** @type {const} */ ([
      [integration, { commit: hollow }],
      [check, { baseCommit: hollow }],
    ])) {
      await t.store.run('UPDATE jobs SET metadata=? WHERE id=?', [
        JSON.stringify({ ...job.metadata, ...patch }),
        job.id,
      ]);
    }
    b.candidate = hollow;
    assert.ok(a.batch?.passed);
    a.batch.passed.head = hollow;
    await saveLane(repo.ctx, old, lane);
    await processProject(repo.ctx, repo.p);
    const tip = await repo.run('rev-parse', 'main');
    assert.equal(tip, before);
    const entries = await entriesOf(repo);
    for (const id of Object.values(ids)) {
      const entry = entries.get(id);
      assert.equal(entry?.state, 'waiting');
      assert.equal(entry.solo, true);
      assert.match(String(entry.reason), /reviewed/);
    }
    // Both land in full once each of them runs alone.
    await settle(repo);
    const files = await filesAt(repo, 'main');
    assert.deepEqual(files, ['a', 'b', 'target']);
  });
}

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

it('drops only the member whose branch moved right before the push', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p, run } = repo;
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  await settle(repo, landing(repo, ids));
  const before = await run('rev-parse', 'main');
  repo.hooks.authorize = async () => {
    await run('branch', '-f', `vespiary/${ids.b}`, before);
  };
  await processProject(ctx, p);
  repo.hooks.authorize = undefined;
  const tip = await run('rev-parse', 'main');
  assert.equal(tip, before);
  const entries = await entriesOf(repo);
  assert.equal(entries.get(ids.a)?.solo, undefined);
  assert.match(String(entries.get(ids.b)?.reason), /Reviewed branch moved/);
  await settle(repo);
  const later = await entriesOf(repo);
  assert.equal(later.get(ids.a)?.state, 'landed');
  assert.equal(later.get(ids.b)?.state, 'retired');
  assert.equal(later.get(ids.c)?.state, 'landed');
});

it('keeps a batch together if a login fails for a moment before the push', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  await settle(repo, landing(repo, ids));
  repo.hooks.authorize = async () => {
    // Only the type says that another try can work.
    throw unavailable('the git login changed, retry');
  };
  await processProject(repo.ctx, repo.p);
  repo.hooks.authorize = undefined;
  const entries = await entriesOf(repo);
  assert.deepEqual(
    Object.values(ids).map(id => [
      entries.get(id)?.state,
      entries.get(id)?.solo,
    ]),
    Object.values(ids).map(() => ['waiting', undefined]),
    entries.get(ids.a)?.reason
  );
  await settle(repo, async () => {
    t.clock.advance(60000);
    return false;
  });
  const main = await subjects(repo);
  assert.deepEqual(main.slice(-3), ['a', 'b', 'c']);
});

for (const scenario of ['landed', 'landed below another commit', 'lost']) {
  it(`recovers a batch after the daemon stops during the push (${scenario})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    const { ctx, p, run } = repo;
    const ids = await submitAll(repo, ['a', 'b']);
    await settle(repo, landing(repo, ids));
    const before = await run('rev-parse', 'main');
    // The marker is on disk, and the process ends around the push.
    const old = await readLane(ctx, p);
    const lane = structuredClone(old);
    const [a, b] = lane.entries;
    a.inFlight = 'earlier process';
    await saveLane(ctx, old, lane);
    let tip = before;
    if (scenario !== 'lost') {
      tip = String(b.candidate);
      if (scenario !== 'landed') {
        const tree = `${tip}^{tree}`;
        tip = await run('commit-tree', tree, '-p', tip, '-m', 'later');
      }
      await run('update-ref', 'refs/heads/main', tip);
    }
    await processProject(ctx, p);
    const next = await readLane(ctx, p);
    if (scenario !== 'lost') {
      assert.deepEqual(
        next.entries.map(e => [e.state, e.observedBase, e.inFlight]),
        [a, b].map(() => ['landed', tip, undefined])
      );
      assert.equal(next.paused, false);
      return;
    }
    assert.equal(next.paused, true);
    assert.deepEqual(
      next.entries.map(e => e.state),
      ['unknown: verify', 'unknown: verify']
    );
    // Any member settles the push they share.
    await control(
      ctx,
      {
        action: 'reconcile',
        id: b.id,
        candidate: b.candidate,
        outcome: 'not-landed',
      },
      'operator',
      true
    );
    await control(ctx, { action: 'resume', id: p.id }, 'operator', true);
    await settle(repo);
    const main = await subjects(repo);
    assert.deepEqual(main.slice(-2), ['a', 'b']);
  });
}

it('asks the remote again if it was unreachable after a restart', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p, run } = repo;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo, landing(repo, ids));
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  const [a, b] = lane.entries;
  a.inFlight = 'earlier process';
  await saveLane(ctx, old, lane);
  await run('update-ref', 'refs/heads/main', String(b.candidate));
  const bin = join(t.paths.home, 'bin');
  await mkdir(bin);
  const script =
    "#!/bin/sh\necho 'fatal: Could not resolve host' >&2\nexit 128\n";
  await writeFile(join(bin, 'git'), script, { mode: 0o755 });
  ctx.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  await processProject(ctx, p);
  const waiting = await readLane(ctx, p);
  assert.deepEqual(
    waiting.entries.map(e => [e.state, e.inFlight, e.retryAt]),
    [
      ['landing', 'earlier process', ctx.clock.now() + 15000],
      ['landing', undefined, undefined],
    ]
  );
  assert.match(String(waiting.entries[0].reason), /network|resolve host/i);
  ctx.env = undefined;
  await processProject(ctx, p);
  const early = await readLane(ctx, p);
  assert.deepEqual(early, waiting, 'not before the pause ends');
  t.clock.advance(15000);
  await processProject(ctx, p);
  const next = await readLane(ctx, p);
  assert.deepEqual(
    next.entries.map(e => [e.state, e.retryAt, e.attempt]),
    [
      ['landed', undefined, undefined],
      ['landed', undefined, undefined],
    ]
  );
});

it('asks for a person once the remote stays unreachable after a restart', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a']);
  await settle(repo, landing(repo, ids));
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  lane.entries[0].inFlight = 'earlier process';
  await saveLane(ctx, old, lane);
  let asked = 0;
  t.services.git.getMapping = async () => {
    asked++;
    throw unavailable('api.github.com did not answer');
  };
  for (let minute = 0; minute < 60; minute++) {
    await processProject(ctx, p);
    t.clock.advance(60000);
  }
  assert.equal(asked, 11);
  const next = await readLane(ctx, p);
  assert.equal(next.paused, true);
  assert.equal(next.entries[0].state, 'unknown: verify');
  assert.equal(next.entries[0].inFlight, undefined);
  const alerts = t
    .eventsOf('alert')
    .filter(({ data }) => data.alertTitle === 'Merge unknown: verify');
  assert.equal(alerts.length, 1);
});

it('asks a person if only they can let the queue check a landing', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p } = repo;
  const ids = await submitAll(repo, ['a']);
  await settle(repo, landing(repo, ids));
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  lane.entries[0].inFlight = 'earlier process';
  await saveLane(ctx, old, lane);
  let error = unavailable('api.github.com did not answer');
  t.services.git.getMapping = async () => {
    throw error;
  };
  await processProject(ctx, p);
  let next = await readLane(ctx, p);
  assert.equal(next.entries[0].state, 'landing');
  for (const lasting of [
    unavailable('the OAuth login expired, sign in again'),
    unavailable('git.test did not answer', invalid('blocked')),
  ]) {
    await saveLane(ctx, next, lane);
    error = lasting;
    await processProject(ctx, p);
    next = await readLane(ctx, p);
    assert.equal(next.entries[0].state, 'unknown: verify', lasting.message);
    const alert = t.eventsOf('alert').at(-1);
    assert.equal(alert?.data.alertTitle, 'Merge unknown: verify');
  }
});

it('keeps newly reviewed work while a landing waits for its outcome', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, { ...policy, queueReviewedWork: true });
  const { ctx, p, work, commit, submit, queue, serve } = repo;
  const ids = await submitAll(repo, ['a']);
  await settle(repo, landing(repo, ids));
  await work('switch', '-qC', 'b', 'main');
  await commit('b', { b: 'b\n' });
  const base = await work('rev-parse', 'main');
  const b = await submit(base);
  await queue.enqueue(
    {
      project: p.id,
      title: 'review',
      prompt: 'review',
      kind: 'review',
      parentId: b.id,
      mode: 'ro',
    },
    { by: 'test' }
  );
  await serve();
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  lane.entries[0].inFlight = 'earlier process';
  await saveLane(ctx, old, lane);
  // The process stopped during a push. Approved work finished before restart.
  await discover(ctx);
  await saveLane(ctx, lane, old);
  await discover(ctx);
  const entries = await entriesOf(repo);
  assert.ok(entries.get(b.id), 'the reviewed work got lost');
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

it('does not confirm an interrupted batch whose history lacks a member', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p, run } = repo;
  const ids = await submitAll(repo, ['a', 'b']);
  await settle(repo, landing(repo, ids));
  const old = await readLane(ctx, p);
  const lane = structuredClone(old);
  const [a, b] = lane.entries;
  const tree = `${a.candidate}^{tree}`;
  const parent = String(a.candidate);
  const hollow = await run('commit-tree', tree, '-p', parent, '-m', 'b');
  b.candidate = hollow;
  a.inFlight = 'earlier process';
  await saveLane(ctx, old, lane);
  await run('update-ref', 'refs/heads/main', hollow);
  await processProject(ctx, p);
  const next = await readLane(ctx, p);
  assert.deepEqual(
    next.entries.map(e => e.state),
    ['unknown: verify', 'unknown: verify']
  );
  const inspection = await control(
    ctx,
    { action: 'inspect', id: a.id, candidate: a.candidate },
    'operator',
    true
  );
  assert.equal(inspection?.outcome, 'not-landed');
  assert.match(inspection.explanation, /not every reviewed change/);
});

it('resumes at every step after a restart', async () => {
  await using t = await createTestServices();
  const repo = await lab(t, policy);
  const { ctx, p, serve } = repo;
  const ids = await submitAll(repo, ['a', 'b', 'c']);
  const { kv } = t.services;
  const write = kv.compareAndSet;
  let left = 0;
  kv.compareAndSet = async (namespace, ...args) => {
    if (namespace === 'merge.queue' && left-- <= 0) {
      throw new Error('Process stopped');
    }
    return write(namespace, ...args);
  };
  for (let i = 0; i < 90; i++) {
    // The process ends before its first, second or third write.
    left = i % 3;
    await processProject(ctx, p).catch(() => {});
    await serve();
    const lane = await readLane(ctx, p);
    if (lane.paused || lane.entries.every(e => e.state === 'landed')) {
      break;
    }
  }
  kv.compareAndSet = write;
  const lane = await readLane(ctx, p);
  assert.deepEqual(
    lane.entries.map(e => e.state),
    Object.values(ids).map(() => 'landed'),
    lane.entries[0].reason
  );
  const main = await subjects(repo);
  assert.deepEqual(main.slice(-3), ['a', 'b', 'c']);
});

for (const reason of [
  'git transport failed: network error',
  'cannot verify branch protection for vespiary/j: HTTP 502',
]) {
  it(`publishes a candidate again after an outage (${reason})`, async () => {
    await using t = await createTestServices();
    const repo = await lab(t, policy);
    let failures = 2;
    // The front and a follower each lose one push.
    repo.hooks.publish = job =>
      /Integrate/.test(job.title) && failures-- > 0 ? reason : undefined;
    const ids = await submitAll(repo, ['a', 'b']);
    await settle(repo, async () => {
      t.clock.advance(60000);
      return false;
    });
    const entries = await entriesOf(repo);
    assert.deepEqual(
      Object.values(ids).map(id => entries.get(id)?.state),
      ['landed', 'landed']
    );
  });
}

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
