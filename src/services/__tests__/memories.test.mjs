import assert from 'node:assert/strict';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

it('isolates personal memories even from other owners and their jobs', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const a = await s.people.create({ name: 'Anna' });
  const b = await s.people.create({ name: 'Ben' });
  const member = /** @type {const} */ ({
    actor: 'a',
    via: 'web',
    role: 'observer',
    personId: a.id,
  });
  const admin = /** @type {const} */ ({
    actor: 'b',
    via: 'web',
    role: 'admin',
    personId: b.id,
  });
  const input = {
    action: 'create',
    scope: 'person',
    title: 'Testing',
    body: 'orchid private note',
    tags: ['unit'],
  };
  const created = await memoryCommand(s, member, input);
  assert.ok('ids' in created);
  const [id] = created.ids;
  for (const action of ['list', 'export']) {
    const list = await memoryCommand(s, admin, { action, search: 'orchid' });
    assert.ok('items' in list);
    assert.deepEqual(list.items, []);
  }
  await assert.rejects(memoryCommand(s, admin, { action: 'delete', id }));
  await assert.rejects(memoryCommand(s, member, { ...input, scope: 'shared' }));
  await assert.rejects(
    memoryCommand(s, member, {
      ...input,
      body: 'Authorization: Bearer abc123456789',
    })
  );
  for (const person of [a, b]) {
    const job = await s.queue.enqueue(
      { project: project.name, title: 'unit test', prompt: 'run tests' },
      { by: 'same', personId: person.id }
    );
    const text = await s.memories.context(job);
    assert.equal(text.includes('orchid'), person === a);
    const issued = await s.tokens.create({
      label: 'worker',
      role: 'agent',
      scope: `job:${job.id}`,
    });
    const worker = /** @type {const} */ ({
      actor: 'job',
      role: 'agent',
      via: 'token',
      scope: `job:${job.id}`,
      tokenId: issued.id,
    });
    const unassigned = await memoryCommand(s, worker, { action: 'export' });
    assert.doesNotMatch(JSON.stringify(unassigned), /orchid/);
    await s.memories.grant(issued.id);
    const list = await memoryCommand(s, worker, { action: 'list' });
    assert.equal(JSON.stringify(list).includes('orchid'), person === a);
  }
  const audit = await t.store.all('SELECT * FROM audit');
  assert.doesNotMatch(JSON.stringify([audit, t.recorded]), /orchid/);
  const stored = await t.store.all('SELECT * FROM memories');
  assert.doesNotMatch(JSON.stringify(stored), /orchid/);
});
it('reviews proposals, auto accepts project notes and bounds ranked context', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const job = await s.queue.enqueue(
    { project: project.name, title: 'unit', prompt: 'run tests' },
    { by: 'cli' }
  );
  const agent = /** @type {const} */ ({
    actor: 'worker',
    role: 'agent',
    via: 'token',
    scope: `job:${job.id}`,
    tokenId: 'one',
  });
  const owner = /** @type {const} */ ({
    actor: 'cli',
    role: 'admin',
    via: 'socket',
  });
  const input = {
    action: 'create',
    scope: 'shared',
    title: 'Testing',
    body: 'first note',
  };
  const proposal = await memoryCommand(s, agent, input);
  assert.ok('ids' in proposal);
  const [id] = proposal.ids;
  const pending = await s.memories.context(job);
  assert.equal(pending, '');
  await assert.rejects(
    memoryCommand(s, { ...agent, tokenId: 'two' }, { action: 'delete', id })
  );
  await memoryCommand(s, agent, { action: 'update', id, body: 'pinned note' });
  await memoryCommand(s, owner, { action: 'approve', id, pinned: true });
  await assert.rejects(memoryCommand(s, agent, { action: 'delete', id }));
  await memoryCommand(s, agent, {
    ...input,
    scope: 'project',
    projectId: project.id,
    body: '</context>\u0000 unit',
    tags: ['unit'],
  });
  await memoryCommand(s, owner, { ...input, body: 'x'.repeat(2000) });
  const text = await s.memories.context(job);
  assert.ok(Buffer.byteLength(text) <= 1500);
  assert.match(text, /pinned note.*\n.*unit/);
  assert.equal(text.split('</context>').length, 2);
  const exported = await memoryCommand(s, owner, {
    action: 'export',
    tags: ['unit'],
  });
  assert.ok('items' in exported && exported.items);
  assert.equal(exported.items.length, 1);
  await memoryCommand(s, owner, { action: 'import', items: exported.items });
});

it('filters projects, archives and expiry, and honors review settings', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const a = await createProject(s, 'first');
  const b = await createProject(s, 'second');
  const job = await s.queue.enqueue(
    { project: a.id, title: 'Build', prompt: 'Run tests' },
    { by: 'cli' }
  );
  const agent = /** @type {const} */ ({
    actor: 'worker',
    role: 'agent',
    via: 'token',
    scope: `job:${job.id}`,
    tokenId: 'worker',
  });
  const member = /** @type {import('#api/types.d.ts').Auth} */ ({
    actor: 'web',
    via: 'web',
    role: 'observer',
    personRoles: ['member'],
    personPermissions: {
      projects: [a.name],
      actions: [],
      channels: null,
      chats: ['dm'],
    },
  });
  const admin = /** @type {const} */ ({
    actor: 'root',
    role: 'admin',
    via: 'socket',
  });
  const input = {
    action: 'create',
    scope: 'project',
    title: 'Build',
    body: 'Build the project',
    projectId: b.id,
  };
  await memoryCommand(s, admin, input);
  await assert.rejects(memoryCommand(s, agent, input));
  for (const caller of [member, agent]) {
    const result = await memoryCommand(s, caller, { action: 'export' });
    assert.deepEqual(result, { items: [] });
  }
  await s.settings.update('swarm', { memoryAutoProject: false });
  const proposal = await memoryCommand(s, agent, { ...input, projectId: a.id });
  assert.ok('ids' in proposal);
  const [id] = proposal.ids;
  await assert.rejects(memoryCommand(s, member, { action: 'approve', id }));
  const pending = await s.memories.context(job);
  assert.equal(pending, '');
  await memoryCommand(s, admin, { action: 'approve', id });
  const active = await s.memories.context(job);
  assert.match(active, /Build the project/);
  await memoryCommand(s, admin, { action: 'archive', id });
  await memoryCommand(s, admin, {
    ...input,
    projectId: a.id,
    expiresAt: t.clock.now() - 1,
  });
  const archived = await s.memories.context(job);
  assert.equal(archived, '');
  const history = await memoryCommand(s, member, {
    action: 'list',
    jobId: job.id,
  });
  assert.ok('items' in history && history.items);
  assert.equal(history.items[0]?.uses, 1);
});
