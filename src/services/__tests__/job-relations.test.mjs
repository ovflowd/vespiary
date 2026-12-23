import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices, createProject } from '#test/services.mjs';

const actor = { by: 'tester' };
it('aggregates sub-jobs, gates dependencies and keeps follow-ups independent', async () => {
  await using t = await createTestServices();
  const { queue, jobs } = t.services;
  const project = await createProject(t.services);
  const data = { project: project.id, title: 'Implement', prompt: 'task' };
  const root = await queue.enqueue(data, actor);
  const child = await queue.enqueue(
    { ...data, title: 'Review round 1:', parent: root.id, priority: 1 },
    actor
  );
  const next = await queue.enqueue(
    {
      ...data,
      followUpOf: root.id,
      dependsOn: [child.id],
      priority: 2,
      metadata: { findingKey: 'review:0' },
    },
    actor
  );
  const first = await queue.lease({ nodeId: 'n1' });
  assert.equal(first?.id, child.id);
  await queue.complete(child.id, String(first?.leaseToken), {
    resultSummary: 'done',
  });
  const second = await queue.lease({ nodeId: 'n1' });
  assert.equal(second?.id, next.id);
  const view = await jobs.get(root.id);
  assert.equal(view.aggregate?.succeeded, 1);
  assert.equal(view.children?.[0]?.resultSummary, 'done');
  assert.equal(view.children?.[0]?.title, 'Review round 1:');
  assert.equal(view.followUps?.[0]?.id, next.id);
  assert.equal(view.followUps?.[0]?.findingKey, 'review:0');
  const report = await jobs.readResult(root.id, true);
  assert.match(report ?? '', /done/);
  const own = await jobs.readResult(root.id);
  assert.equal(own, null);
  const tree = await jobs.tree(view);
  assert.equal(tree.length, 3);
});
it('limits spawning and cancels only queued sub-jobs on confirmation', async () => {
  await using t = await createTestServices();
  const { queue, jobs, settings } = t.services;
  const project = await createProject(t.services);
  const data = { project: project.id, title: 'Implement', prompt: 'task' };
  const root = await queue.enqueue(data, actor);
  const child = await queue.enqueue({ ...data, parent: root.id }, actor);
  const next = await queue.enqueue({ ...data, followUpOf: root.id }, actor);
  await settings.update('swarm', { spawn: { maxPerJob: 2 } });
  await assert.rejects(
    queue.enqueue({ ...data, parent: root.id }, actor),
    /budget/
  );
  await assert.rejects(
    queue.enqueue({ ...data, dependsOn: ['missing'] }, actor),
    /Dependency/
  );
  await queue.cancel(root.id, { ...actor, cascade: true });
  const cancelled = await jobs.get(child.id);
  const independent = await jobs.get(next.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(independent.state, 'queued');
});

it('honours project policy, isolates references and parks blocked work', async () => {
  await using t = await createTestServices();
  const { queue, jobs, projects } = t.services;
  const project = await createProject(t.services);
  const other = await createProject(t.services, 'other');
  const input = { project: project.id, title: 'Root', prompt: 'task' };
  const root = await queue.enqueue(input, actor);
  await assert.rejects(
    queue.enqueue({ ...input, project: other.id, parent: root.id }, actor),
    /Origin/
  );
  await projects.update(project.id, {
    providerOverrides: { spawn: { enabled: false } },
  });
  await assert.rejects(
    queue.enqueue({ ...input, parent: root.id }, actor),
    /disabled/
  );
  await projects.update(project.id, {
    providerOverrides: { spawn: { enabled: true, maxDepth: 1 } },
  });
  const child = await queue.enqueue({ ...input, parent: root.id }, actor);
  await assert.rejects(
    queue.enqueue({ ...input, parent: child.id }, actor),
    /depth/
  );
  const blocked = await queue.enqueue(
    { ...input, dependsOn: [root.id] },
    actor
  );
  await queue.cancel(root.id, actor);
  await queue.lease({ nodeId: 'n1' });
  const parked = await jobs.get(blocked.id);
  assert.equal(parked.state, 'parked');
  assert.match(parked.error ?? '', /Dependency/);
  const page = await jobs.list({ relation: 'parent' });
  assert.deepEqual(
    page.map(j => j.id),
    [child.id]
  );
  await jobs.setStack(child, true, actor.by);
  const detached = await jobs.tree(root);
  assert.equal(detached.length, 1);
  await jobs.setStack(child, false, actor.by);
  const attached = await jobs.tree(root);
  assert.equal(attached.length, 2);
});

it('enforces spawn policy for both parent forms', async () => {
  for (const field of ['parent', 'parentId']) {
    await using t = await createTestServices();
    const { queue, settings } = t.services;
    const project = await createProject(t.services);
    const input = { project: project.id, title: 'Root', prompt: 'task' };
    const root = await queue.enqueue({ ...input, labels: ['build'] }, actor);
    const child = {
      ...input,
      mode: /** @type {const} */ ('ro'),
      [field]: root.id,
    };
    await settings.update('swarm', { spawn: { enabled: false } });
    await assert.rejects(queue.enqueue(child, actor), /disabled/);
    await settings.update('swarm', { spawn: { enabled: true, maxPerJob: 1 } });
    const created = await queue.enqueue(child, actor);
    assert.ok(created.labels.includes('build'));
    await assert.rejects(queue.enqueue(child, actor), /budget/);
  }
});

it('keeps worker provider restrictions across attempts', async () => {
  await using t = await createTestServices();
  const { queue, settings } = t.services;
  const project = await createProject(t.services);
  await settings.update('swarm', { fallbacks: ['claude'] });
  const job = await queue.enqueue(
    {
      project: project.id,
      title: 'Child',
      prompt: 'task',
      provider: 'codex',
      metadata: { providerLocked: true },
    },
    actor
  );
  const request = { nodeId: 'n1' };
  for (const attempt of ['initial', 'retry']) {
    await assert.rejects(
      queue.setModel(job.id, { provider: 'claude' }, actor),
      /pinned/
    );
    const unavailable = await queue.lease({
      ...request,
      unavailable: { codex: 'offline' },
    });
    assert.ok(!unavailable);
    const lease = await queue.lease(request);
    assert.equal(lease?.provider, 'codex');
    if (attempt === 'initial') {
      await queue.fail(job.id, String(lease?.leaseToken), {
        error: 'temporary',
      });
      t.clock.advance(86400000);
    }
  }
});

it('preserves prerequisites when rerunning dependent jobs', async () => {
  for (const removed of [false, true]) {
    await using t = await createTestServices();
    const { queue, jobs } = t.services;
    const project = await createProject(t.services);
    const input = { project: project.id, title: 'Root', prompt: 'task' };
    const root = await queue.enqueue(input, actor);
    const next = await queue.enqueue({ ...input, dependsOn: [root.id] }, actor);
    await queue.cancel(next.id, actor);
    await queue.cancel(root.id, actor);
    if (removed) {
      await t.store.run('DELETE FROM jobs WHERE id=?', [root.id]);
      await assert.rejects(queue.rerun(next.id, actor), /Dependency/);
    } else {
      const copy = await queue.rerun(next.id, actor);
      const lease = await queue.lease({ nodeId: 'n1' });
      assert.ok(!lease);
      const parked = await jobs.get(copy.id);
      assert.equal(parked.state, 'parked');
    }
  }
});

it('keeps parent summaries before child results', async () => {
  for (const field of ['parent', 'parentId']) {
    await using t = await createTestServices();
    const { queue, jobs } = t.services;
    const project = await createProject(t.services);
    const input = { project: project.id, title: 'Root', prompt: 'task' };
    const root = await queue.enqueue(input, actor);
    const lease = await queue.lease({ nodeId: 'n1' });
    await queue.complete(root.id, String(lease?.leaseToken), {
      resultSummary: 'Parent summary',
    });
    await queue.enqueue(
      { ...input, title: 'Pending child', mode: 'ro', [field]: root.id },
      actor
    );
    const report = await jobs.readResult(root.id, true);
    assert.match(report ?? '', /^Parent summary[\s\S]*Pending child/);
  }
});

it('identifies referenced reviews by target and retains their stored title', async () => {
  await using t = await createTestServices();
  const { queue, jobs } = t.services;
  const project = await createProject(t.services);
  const data = { project: project.id, title: 'Checkout', prompt: 'task' };
  const root = await queue.enqueue(data, actor);
  const title = 'Review round 1: Checkout';
  const review = await queue.enqueue(
    { ...data, title, kind: 'review', mode: 'ro', parentId: root.id },
    actor
  );
  const note = await queue.enqueue({ ...data, prompt: review.id }, actor);
  const view = await jobs.get(note.id);
  const link = view.relations?.find(row => row.id === review.id);
  assert.equal(link?.type, 'references');
  assert.equal(link.kind, 'review');
  assert.equal(link.reviewTarget, root.id);
  assert.equal(link.title, data.title);
  assert.equal(link.originalTitle, title);
});

it('leases other projects while a parent waits in one with damaged settings', async () => {
  await using t = await createTestServices();
  const { queue, jobs, eventsLog } = t.services;
  const damaged = await createProject(t.services, 'damaged');
  const good = await createProject(t.services, 'good');
  const input = { title: 'Work', prompt: 'task' };
  const parent = await queue.enqueue(
    { ...input, project: damaged.id, provider: 'codex' },
    actor
  );
  const child = await queue.enqueue(
    { ...input, project: damaged.id, parent: parent.id },
    actor
  );
  const ready = await queue.enqueue(
    { ...input, project: good.id, priority: 1 },
    actor
  );
  await t.store.run("UPDATE jobs SET state='failed' WHERE id=?", [child.id]);
  await t.store.run('UPDATE projects SET provider_overrides=? WHERE id=?', [
    '[]',
    damaged.id,
  ]);

  const leased = await queue.lease({ nodeId: 'n1' });
  assert.equal(leased?.id, ready.id);
  const waiting = await jobs.get(parent.id);
  assert.equal(waiting.state, 'queued');
  const alerts = await eventsLog.recent({ types: ['alert'] });
  assert.match(JSON.stringify(alerts), /Invalid stored project settings/);
});
