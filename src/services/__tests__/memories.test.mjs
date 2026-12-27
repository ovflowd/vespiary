import assert from 'node:assert/strict';
import { it } from 'node:test';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createSecrets } from '#core/secrets.mjs';
import { approveMemory } from '#test/memories.mjs';
import {
  TEST_KEY,
  createProject,
  createTestServices,
} from '#test/services.mjs';

/** @import { Auth } from '#api/types.d.ts' */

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
  const preview = await memoryCommand(s, admin, {
    action: 'retrieve',
    projectId: project.id,
    body: 'orchid',
  });
  assert.ok('matches' in preview);
  assert.deepEqual(preview.matches, []);
  assert.deepEqual(preview.excluded, []);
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
    assert.equal(job.requesterPersonId, person.id);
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
it('reviews proposals, requires project approval and bounds ranked context', async () => {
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
  await approveMemory(s, owner, id, { pinned: true });
  await assert.rejects(memoryCommand(s, agent, { action: 'delete', id }));
  const projectNote = await memoryCommand(s, agent, {
    ...input,
    scope: 'project',
    projectId: project.id,
    body: '</context>\u0000 unit',
    tags: ['unit'],
  });
  assert.ok('ids' in projectNote);
  await approveMemory(s, owner, projectNote.ids[0]);
  await memoryCommand(s, owner, { ...input, body: 'x'.repeat(2000) });
  const text = await s.memories.context(job);
  const preview = await memoryCommand(s, owner, {
    action: 'retrieve',
    projectId: project.id,
    body: 'unit',
  });
  assert.ok('matches' in preview);
  assert.deepEqual(
    preview.excluded.map(m => m.reason),
    ['Over the token budget']
  );
  assert.deepEqual(
    preview.matches.map(m => m.score),
    [0, 6]
  );
  assert.deepEqual(preview.matches[1].matchedTags, ['unit']);
  assert.deepEqual(preview.matches[1].matchedWords, ['unit']);
  assert.ok('score' in preview.excluded[0]);
  assert.equal(preview.excluded[0].score, 0);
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

it('filters projects, archives and expiry, and requires review', async () => {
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
  const member = /** @type {Auth} */ ({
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
  const proposal = await memoryCommand(s, agent, { ...input, projectId: a.id });
  assert.ok('ids' in proposal);
  const [id] = proposal.ids;
  await assert.rejects(memoryCommand(s, member, { action: 'approve', id }));
  const pending = await s.memories.context(job);
  assert.equal(pending, '');
  const test = { action: 'retrieve', projectId: a.id, body: 'Build' };
  const before = await memoryCommand(s, admin, test);
  assert.ok('matches' in before);
  assert.deepEqual(before.excluded.map(m => m.reason).toSorted(), [
    'Awaiting review',
    'Wrong scope',
  ]);
  await approveMemory(s, admin, id);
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
  const after = await memoryCommand(s, admin, test);
  assert.ok('matches' in after);
  assert.deepEqual(after.excluded.map(m => m.reason).toSorted(), [
    'Archived',
    'Expired',
    'Wrong scope',
  ]);
  const history = await memoryCommand(s, member, {
    action: 'list',
    jobId: job.id,
  });
  assert.ok('items' in history && history.items);
  assert.equal(history.items[0]?.uses, 1);
});

it('keeps worker and orchestrator writes pending across the HTTP, CLI and tool dispatcher', async () => {
  await using test = await createTestServices();
  const s = test.services;
  const project = await createProject(s);
  const person = await s.people.create({ name: 'Anna' });
  const job = await s.queue.enqueue(
    { project: project.id, title: 'Test', prompt: 'Test' },
    { by: 'web', personId: person.id }
  );
  const scope = `job:${job.id}`;
  const token = await s.tokens.create({
    label: 'worker',
    role: 'agent',
    scope,
  });
  await s.memories.grant(token.id);
  const worker = /** @type {const} */ ({
    role: 'agent',
    via: 'token',
    actor: 'job',
    scope,
    tokenId: token.id,
  });
  const owner = /** @type {const} */ ({
    role: 'admin',
    via: 'web',
    actor: 'owner',
    personId: person.id,
  });
  for (const kind of ['shared', 'project', 'person']) {
    const note = {
      action: 'create',
      scope: kind,
      projectId: project.id,
      title: 'Test',
      body: 'Test',
      status: 'active',
    };
    for (const tool of [true, false]) {
      await memoryCommand(s, worker, { ...note, body: `Test ${tool}` }, tool);
    }
    await memoryCommand(s, owner, note);
    const rows = await memoryCommand(s, owner, { action: 'list', scope: kind });
    assert.ok('items' in rows && rows.items);
    assert.deepEqual(rows.items.map(row => row.status).toSorted(), [
      'active',
      'pending',
      'pending',
    ]);
  }
  const proposal = await memoryCommand(
    s,
    { actor: 'orch', via: 'token', role: 'orchestrator' },
    { action: 'create', scope: 'shared', title: 'Test', body: 'Test' }
  );
  assert.ok('ids' in proposal);
  const row = await test.store.get('SELECT status FROM memories WHERE id=?', [
    proposal.ids[0],
  ]);
  assert.equal(row?.status, 'pending');
});

it('keeps pre-upgrade notes accessible and isolates unsafe context', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const admin = /** @type {const} */ ({
    actor: 'owner',
    via: 'web',
    role: 'admin',
  });
  const secrets = createSecrets(TEST_KEY);
  const notes = [
    { title: 'Visual Basic', body: 'Use Option Explicit.' },
    { title: 'Makefile', body: 'build:\n\tmake all\n', tags: ['sales, EU'] },
    { title: 'Bearer', body: 'Abc12345Def67890' },
  ];
  for (const [index, note] of notes.entries()) {
    const id = `legacy${index}`;
    const sealed = secrets.seal(JSON.stringify(note), `memory:${id}`);
    await t.store.run(
      "INSERT INTO memories(id,scope,status,author,source,pinned,created_at,updated_at,nonce,ciphertext,tag) VALUES(?,'shared','active','owner','person',1,1,1,?,?,?)",
      [id, sealed.nonce, sealed.ciphertext, sealed.tag]
    );
  }
  const job = await s.queue.enqueue(
    { project: project.name, title: 'Build', prompt: 'run tests' },
    { by: 'cli' }
  );
  const text = await s.memories.context(job);
  assert.doesNotMatch(text, /Visual Basic|Option Explicit/);
  assert.match(text, /Makefile/);
  assert.doesNotMatch(text, /Abc12345/);
  const chat = await s.memories.chat('person', 'Build');
  assert.doesNotMatch(chat, /Visual Basic|Option Explicit/);
  assert.doesNotMatch(chat, /Abc12345/);
  for (const action of ['list', 'export']) {
    const result = await memoryCommand(s, admin, { action });
    assert.ok('items' in result && result.items);
    const items = result.items;
    assert.equal(items.length, 3);
    for (const [i, note] of notes.entries()) {
      const item = items.find(m => m.id === `legacy${i}`);
      assert.equal(item?.body, note.body);
      assert.deepEqual(item?.tags, note.tags ?? []);
      assert.equal(item?.needsReview, i !== 1);
    }
  }
  const found = await memoryCommand(s, admin, {
    action: 'list',
    search: 'Abc12345',
    id: 'legacy2',
  });
  assert.ok('reviewCount' in found);
  assert.equal(found.reviewCount, 1);
  await memoryCommand(s, admin, {
    action: 'update',
    id: 'legacy2',
    title: 'Revised',
    body: 'ordinary words',
  });
  const revised = await s.memories.context(job);
  assert.match(revised, /ordinary words/);
  await t.store.run("UPDATE memories SET ciphertext=? WHERE id='legacy2'", [
    Buffer.from('unreadable'),
  ]);
  await memoryCommand(s, admin, { action: 'delete', id: 'legacy2' });
  await memoryCommand(s, admin, { action: 'delete', id: 'legacy0' });
  const remaining = await memoryCommand(s, admin, { action: 'list' });
  assert.ok('total' in remaining);
  assert.equal(remaining.total, 1);
});

it('rejects credentials across memory fields without exposing their values', async () => {
  await using t = await createTestServices();
  const admin = /** @type {const} */ ({
    actor: 'owner',
    via: 'web',
    role: 'admin',
  });
  await assert.rejects(
    memoryCommand(t.services, admin, {
      action: 'create',
      scope: 'shared',
      title: 'Example',
      body: 'Basic',
      tags: ['YWJjZA==.'],
    }),
    /credential/
  );
  const s = t.services;
  const project = await createProject(s);
  const created = await memoryCommand(s, admin, {
    action: 'create',
    scope: 'shared',
    title: 'Build',
    body: 'Original instructions',
    pinned: true,
  });
  assert.ok('ids' in created);
  const cases = [
    ['Basic', 'YTpi'],
    ['Bearer', 'Abc12345Def6789'],
    ['Bearer', 'abcdefghijklmnopqrstuvwxyz'],
    ['Digest', 'x1'],
    ['Token', 'x2'],
    ['Negotiate', 'x3'],
    ['NTLM', 'x4'],
    ['Visual Basic', 'Use Option Explicit.'],
  ];
  for (const [title, body] of cases) {
    const note = { scope: 'shared', title, body, pinned: true };
    for (const command of [
      { action: 'create', ...note },
      { action: 'update', id: created.ids[0], title, body },
      { action: 'import', items: [note] },
    ]) {
      await assert.rejects(memoryCommand(s, admin, command), error => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes(body));
        if (title === 'Visual Basic') {
          assert.match(
            error.message,
            /character 8: the text 'Basic …' looks like a credential; rephrase it, e.g. 'Visual Basic' → 'VB'/
          );
        } else {
          assert.ok(
            error.message.includes(
              `character 1: the text '${title} …' looks like a credential`
            )
          );
        }
        return true;
      });
    }
  }
  const job = await s.queue.enqueue(
    { project: project.name, title: 'Build', prompt: 'run tests' },
    { by: 'cli' }
  );
  const context = await s.memories.context(job);
  const chat = await s.memories.chat('person', 'Build');
  for (const text of [context, chat]) {
    assert.match(text, /Original instructions/);
    for (const [, body] of cases) {
      assert.ok(!text.includes(body));
    }
  }
});

it('previews the owner’s job context without recording use and scopes list facets', async () => {
  await using t = await createTestServices();
  const s = t.services;
  const project = await createProject(s);
  const person = await s.people.create({ name: 'Anna' });
  const owner = /** @type {const} */ ({
    actor: 'admin',
    via: 'web',
    role: 'admin',
    personId: person.id,
  });
  const note = {
    action: 'create',
    title: 'Testing',
    body: 'Run tests',
    scope: 'person',
    tags: ['unit'],
  };
  await memoryCommand(s, owner, note);
  await memoryCommand(s, owner, {
    ...note,
    scope: 'project',
    projectId: project.id,
    tags: ['test'],
  });
  await memoryCommand(s, owner, { ...note, scope: 'shared', expiresAt: 1 });
  const command = {
    action: 'retrieve',
    body: 'unit tests',
    projectId: project.id,
  };
  await assert.rejects(
    memoryCommand(s, { ...owner, role: 'observer' }, command)
  );
  const result = await memoryCommand(s, owner, command);
  assert.ok('matches' in result);
  assert.deepEqual(
    result.matches.map(m => m.scope),
    ['person', 'project']
  );
  assert.deepEqual(result.matches[0].matched, ['unit', 'tests']);
  assert.equal(result.matches[0].score, 6);
  assert.deepEqual(result.matches[0].matchedTags, ['unit']);
  assert.deepEqual(result.matches[0].matchedWords, ['tests']);
  assert.ok(result.matches[0].tokens > 0);
  assert.deepEqual(
    result.excluded.map(m => m.reason),
    ['Expired']
  );
  assert.ok(result.tokens > 0 && result.tokens <= result.budget);
  const list = await memoryCommand(s, owner, {
    action: 'list',
    facets: true,
    limit: 1,
  });
  assert.ok('facets' in list);
  assert.deepEqual(list.facets?.tags, ['test', 'unit']);
  assert.equal(list.facets?.counts.length, 3);
  assert.deepEqual(
    list.facets?.counts.find(group => group.projectId === project.id)
      ?.tagCounts,
    [{ tag: 'test', count: 1 }]
  );
  assert.equal(list.items[0].lastUsed, null);
  assert.equal(list.items[0].uses, 0);
  const job = await s.queue.enqueue(
    { project: project.name, title: 'unit', prompt: 'tests' },
    { by: 'admin', personId: person.id }
  );
  const text = await s.memories.context(job);
  assert.equal(result.tokens, Buffer.byteLength(text));
});
