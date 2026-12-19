import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { memoryCommand } from '#api/routes/memories.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

const admin = /** @type {const} */ ({
  actor: 'cli',
  role: 'admin',
  via: 'socket',
});

/** Simulate the marketplace probe, local weights and inference.
 * @param {import('node:test').TestContext} t - Test
 */
const runtime = t => {
  const calls = /** @type {string[]} */ ([]);
  t.mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ options) => {
      const data = JSON.parse(String(options.body ?? '{}'));
      calls.push(String(options.body ?? url));
      if (url.endsWith('/tags')) {
        return Response.json({
          models: [{ name: 'nomic-embed-text:v1.5' }, { name: 'qwen3:4b' }],
        });
      }
      if (url.endsWith('/show')) {
        return Response.json({
          modelfile: 'FROM /models/blobs/sha256-example',
        });
      }
      if (url.endsWith('/embed')) {
        return Response.json({
          embeddings: data.input.map((/** @type {string} */ s) =>
            /vehicle|car/.test(s) ? [2, 0] : [0, 1]
          ),
        });
      }
      const items = [
        'Authorization: Bearer abc123456789',
        'first',
        'second',
        'third',
        'fourth',
      ].map(body => ({ title: 'Convention', body }));
      items.unshift({ title: 'Authori', body: 'zation: abc123456789' });
      return Response.json({ response: JSON.stringify({ items }) });
    }
  );
  return calls;
};

it('ranks similar notes, reuses encrypted vectors, reindexes edits and falls back offline', async t => {
  await using test = await createTestServices();
  const s = test.services;
  const calls = runtime(t);
  const input = {
    action: 'create',
    scope: 'shared',
    title: 'Transport',
    body: 'vehicle',
  };
  const created = await memoryCommand(s, admin, input);
  assert.ok('ids' in created);
  await memoryCommand(s, admin, { ...input, body: 'noise' });
  await memoryCommand(s, admin, { ...input, body: 'keyword', tags: ['car'] });
  calls.length = 0;
  const text = await s.memories.chat('person', 'car');
  assert.match(text, /keyword.*\n.*vehicle/);
  assert.doesNotMatch(text, /noise/);
  assert.doesNotMatch(JSON.stringify(calls), /vehicle/);
  const exported = await memoryCommand(s, admin, { action: 'export' });
  assert.doesNotMatch(JSON.stringify(exported), /vector|embedding|nonce/);
  await memoryCommand(s, admin, {
    action: 'update',
    id: created.ids[0],
    body: 'bicycle',
  });
  assert.match(JSON.stringify(calls), /bicycle/);
  const edited = await s.memories.chat('person', 'car');
  assert.doesNotMatch(edited, /bicycle/);
  await s.settings.update('providers', {
    ollama: { url: 'https://remote.example' },
  });
  calls.length = 0;
  const offline = await s.memories.chat('person', 'car');
  assert.match(offline, /keyword.*\n.*(bicycle|noise)/);
  assert.equal(calls.length, 0);
});

it('limits successful job proposals and keeps scrubbed project notes pending until review', async t => {
  await using test = await createTestServices();
  const calls = runtime(t);
  const s = test.services;
  const project = await createProject(s);
  /** Complete through the normal lease path. */
  const finish = async (resultText = 'Use Node.') => {
    await s.queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build' },
      { by: 'cli' }
    );
    const job = await s.queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await s.queue.complete(job.id, job.leaseToken, {
      resultText,
    });
    await setImmediate();
    return job.id;
  };
  await finish();
  assert.equal(calls.length, 0);
  await s.settings.update('swarm', {
    memorySuggestionModels: { [project.id]: 'qwen3:4b' },
  });
  await finish('Use Node. password=abc123456789');
  await finish('Authori	zation: abc123456789');
  assert.equal(calls.length, 0);
  const source = await finish();
  await finish();
  assert.equal(calls.filter(call => call.includes('system')).length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /abc123456789/);
  const result = await memoryCommand(s, admin, {
    action: 'list',
    status: 'pending',
    projectId: project.id,
  });
  assert.ok('items' in result && result.items);
  assert.deepEqual(result.items.map(item => item.body).toSorted(), [
    'first',
    'second',
    'third',
  ]);
  assert.ok(result.items.every(item => item.sourceJobId === source));
  const [a, b] = result.items;
  await memoryCommand(s, admin, { action: 'update', id: a.id, body: 'edited' });
  await memoryCommand(s, admin, { action: 'approve', id: a.id });
  await memoryCommand(s, admin, { action: 'reject', id: b.id });
  const active = await memoryCommand(s, admin, {
    action: 'list',
    status: 'active',
  });
  assert.ok('items' in active && active.items);
  assert.deepEqual(
    active.items.map(item => item.body),
    ['edited']
  );
});

it('previews Markdown, deduplicates per owner and imports only pending sections', async () => {
  await using test = await createTestServices();
  const s = test.services;
  const a = await s.people.create({ name: 'Anna' });
  const b = await s.people.create({ name: 'Ben' });
  const caller = /** @type {const} */ ({
    ...admin,
    via: 'web',
    personId: a.id,
  });
  const files = [
    {
      name: 'AGENTS.md',
      text: '# Tests\nRun tests\n## Shell\n~~~sh\n# comment\n~~~',
    },
    { name: 'MEMORY.md', text: 'RUN   tests' },
  ];
  const q = { scope: 'person', files };
  const plan = await memoryCommand(s, caller, { ...q, action: 'preview' });
  assert.ok('sections' in plan);
  assert.equal(plan.sections.length, 2);
  assert.equal(plan.duplicates, 1);
  const empty = await memoryCommand(s, caller, { action: 'export' });
  assert.deepEqual(empty, { items: [] });
  const saved = await memoryCommand(s, caller, {
    ...q,
    action: 'import',
    status: 'active',
  });
  assert.ok('ids' in saved);
  assert.equal(saved.ids.length, 2);
  const again = await memoryCommand(s, caller, { ...q, action: 'import' });
  assert.deepEqual(again, { ids: [], duplicates: 3 });
  const other = await memoryCommand(
    s,
    { ...caller, personId: b.id },
    { ...q, action: 'preview' }
  );
  assert.deepEqual(other, plan);
  const exported = await memoryCommand(s, caller, {
    action: 'export',
    status: 'pending',
    format: 'markdown',
  });
  assert.ok('markdown' in exported && exported.markdown);
  assert.match(exported.markdown, /# Shell\n\n~~~sh\n# comment/);
  await assert.rejects(
    memoryCommand(s, caller, {
      ...q,
      action: 'preview',
      files: [{ name: 'CLAUDE.md', text: 'password=secret' }],
    })
  );
});

it('filters private rows before backfill and skips proposals after personal context', async t => {
  await using test = await createTestServices();
  const s = test.services;
  const person = await s.people.create({ name: 'Anna' });
  const project = await createProject(s);
  const calls = runtime(t);
  await s.settings.update('swarm', {
    memoryEmbeddingModel: null,
    memorySuggestionModels: { [project.id]: 'qwen3:4b' },
  });
  await memoryCommand(
    s,
    { ...admin, via: 'web', personId: person.id },
    { action: 'create', scope: 'person', title: 'Private', body: 'orchid' }
  );
  await memoryCommand(s, admin, {
    action: 'create',
    scope: 'shared',
    title: 'Shared',
    body: 'public',
  });
  await s.settings.update('swarm', {
    memoryEmbeddingModel: 'nomic-embed-text:v1.5',
  });
  const text = await s.memories.chat('different', 'public');
  assert.match(text, /public/);
  assert.doesNotMatch(JSON.stringify(calls), /orchid/);
  await s.queue.enqueue(
    { project: project.id, title: 'Build', prompt: 'orchid' },
    { by: 'web', personId: person.id }
  );
  const job = await s.queue.lease({ nodeId: 'node' });
  assert.ok(job);
  const context = await s.memories.context(job);
  assert.match(context, /orchid/);
  calls.length = 0;
  await s.queue.complete(job.id, job.leaseToken, { resultSummary: 'orchid' });
  await setImmediate();
  assert.equal(calls.length, 0);
});

it('round trips comma tags and literal reference text through edits and imports', async () => {
  await using test = await createTestServices();
  const s = test.services;
  const tags = ['sales, EU', 'beta'];
  const body = '  build:\r\n\techo done\n';
  const created = await memoryCommand(s, admin, {
    action: 'create',
    scope: 'shared',
    title: 'Recipe',
    tags,
    body: `\0\u0007${body}\u202e\u200b`,
  });
  assert.ok('ids' in created);
  const list = await memoryCommand(s, admin, { action: 'list', tags });
  assert.ok('items' in list && list.items);
  assert.equal(list.items[0].body, body);
  await assert.rejects(
    memoryCommand(s, admin, {
      action: 'update',
      id: created.ids[0],
      body: 'Authori\tzation: abc123456789',
    }),
    /possible credential/
  );
  const edited = `${body}\t  echo more  \r\n`;
  await memoryCommand(s, admin, {
    action: 'update',
    id: created.ids[0],
    body: edited,
  });
  const exported = await memoryCommand(s, admin, { action: 'export' });
  assert.ok('items' in exported && exported.items);
  assert.deepEqual(exported.items[0].tags, tags);
  assert.equal(exported.items[0].body, edited);
  const imported = await memoryCommand(s, admin, {
    action: 'import',
    items: exported.items,
  });
  assert.ok('ids' in imported);
  const copy = await memoryCommand(s, admin, {
    action: 'list',
    id: imported.ids[0],
  });
  assert.ok('items' in copy && copy.items);
  assert.deepEqual(copy.items[0].tags, tags);
  assert.equal(copy.items[0].body, edited);
  const recipe = '\tfirst\r\n  second\r\n\tthird';
  const files = [{ name: 'notes.md', text: `# Recipe\r\n\r\n${recipe}` }];
  await memoryCommand(s, admin, { action: 'import', scope: 'shared', files });
  const pending = await memoryCommand(s, admin, {
    action: 'list',
    status: 'pending',
  });
  assert.ok('items' in pending && pending.items);
  assert.equal(pending.items[0].body, recipe);
});

it('rejects split records and skips sensitive model queries', async t => {
  await using test = await createTestServices();
  const s = test.services;
  const calls = runtime(t);
  const project = await createProject(s);
  const note = { scope: 'shared', title: 'Authori', body: 'zation: synthetic' };
  for (const action of ['preview', 'import']) {
    await assert.rejects(
      memoryCommand(s, admin, {
        action,
        scope: 'shared',
        files: [{ name: 'a.md', text: '# Authori\nzation: synthetic' }],
      }),
      /credential/
    );
  }
  await assert.rejects(
    memoryCommand(s, admin, { ...note, action: 'create' }),
    /credential/
  );
  await assert.rejects(
    memoryCommand(s, admin, {
      action: 'import',
      items: [
        {
          ...note,
          title: 'Note',
          body: 'Authori',
          tags: ['zation: synthetic'],
        },
      ],
    }),
    /credential/
  );
  await memoryCommand(s, admin, {
    ...note,
    action: 'create',
    title: 'Note',
    body: 'Useful',
  });
  for (const prompt of [
    'Authori zation: synthetic',
    'Authori\tzation: synthetic',
    '%41uthorization%3A synthetic',
    'Authori&#122;ation: synthetic',
    Buffer.from('Authorization: synthetic').toString('base64'),
    Buffer.from('Authorization: synthetic').toString('hex'),
  ]) {
    await assert.rejects(
      memoryCommand(s, admin, {
        ...note,
        action: 'create',
        title: 'Note',
        body: prompt,
      }),
      /credential/
    );
    const job = await s.queue.enqueue(
      { project: project.id, title: 'Build', prompt },
      { by: 'cli' }
    );
    calls.length = 0;
    await s.memories.chat('person', prompt);
    await s.memories.context(job);
    assert.ok(!calls.some(call => call.includes('"input"')));
  }
});

it('retains personal exposure across deletion and derived jobs on every read path', async t => {
  await using test = await createTestServices();
  const s = test.services;
  const project = await createProject(s);
  const person = await s.people.create({ name: 'Anna' });
  const owner = /** @type {const} */ ({
    ...admin,
    via: 'web',
    personId: person.id,
  });
  const calls = runtime(t);
  await s.settings.update('swarm', {
    memoryEmbeddingModel: null,
    memorySuggestionModels: { [project.id]: 'qwen3:4b' },
  });
  for (const path of [
    'context',
    'search',
    'list',
    'id',
    'export',
    'markdown',
    'mcp',
  ]) {
    const created = await memoryCommand(s, owner, {
      action: 'create',
      scope: 'person',
      title: 'Build',
      body: 'orchid',
    });
    assert.ok('ids' in created);
    const [id] = created.ids;
    const input = { project: project.id, title: 'Build', prompt: 'orchid' };
    await s.queue.enqueue(input, { by: 'web', personId: person.id });
    const job = await s.queue.lease({ nodeId: 'node' });
    assert.ok(job);
    const scope = `job:${job.id}`;
    const token = await s.tokens.create({
      label: 'worker',
      role: 'agent',
      scope,
    });
    await s.memories.grant(token.id);
    const worker = /** @type {const} */ ({
      actor: 'job',
      role: 'agent',
      via: 'token',
      scope,
      tokenId: token.id,
    });
    let reply;
    if (path === 'context') {
      reply = await s.memories.context(job);
    } else {
      reply = await memoryCommand(
        s,
        worker,
        {
          action: ['markdown', 'export'].includes(path) ? 'export' : 'list',
          id: path === 'id' ? id : undefined,
          search: ['search', 'mcp'].includes(path) ? 'orchid' : undefined,
          format: path === 'markdown' ? 'markdown' : undefined,
        },
        path === 'mcp'
      );
    }
    assert.match(JSON.stringify(reply), /orchid/);
    await memoryCommand(s, owner, { action: 'delete', id });
    const flag = await test.store.get(
      'SELECT person_id FROM job_personal_context WHERE job_id=?',
      [job.id]
    );
    assert.equal(flag?.person_id, person.id, path);
    await s.queue.complete(job.id, job.leaseToken, { resultText: 'orchid' });
    await setImmediate();
    if (path === 'context') {
      await s.queue.enqueue({ ...input, parentId: job.id }, { by: 'cli' });
      const child = await s.queue.lease({ nodeId: 'node' });
      assert.ok(child);
      await s.queue.complete(child.id, child.leaseToken, {
        resultText: 'derived',
      });
      await setImmediate();
    }
    assert.equal(calls.length, 0, path);
  }
});
