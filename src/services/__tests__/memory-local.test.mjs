import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createLogger } from '#core/logger.mjs';
import * as localServer from '#providers/local/local-fetch.mjs';
import { migrate } from '#store/migrate.mjs';

/** @import { TestContext } from 'node:test' */

// memory-server.test.mjs covers who the server may belong to.
mock.module('#providers/local/local-fetch.mjs', {
  namedExports: {
    ...localServer,
    /** @type {typeof localServer.localFetch} */
    localFetch: () => (url, init) => fetch(url, init),
  },
});

const { memoryCommand } = await import('#api/routes/memories.mjs');
const { approveMemory } = await import('#test/memories.mjs');
const { createProject, createTestServices } =
  await import('#test/services.mjs');

const admin = /** @type {const} */ ({
  actor: 'cli',
  role: 'admin',
  via: 'socket',
});

/** Simulate the marketplace probe, local weights and inference.
 * @param {TestContext} t - Test
 * @returns {string[]}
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
  /**
   * Complete through the normal lease path.
   * @returns {Promise<string>}
   */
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
  await approveMemory(s, admin, a.id);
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

it('refuses repeats of the local model one by one and stops while memory is off', async t => {
  const log = createLogger({ level: 'silent' });
  const warn = t.mock.method(log, 'warn');
  await using test = await createTestServices({ log });
  const calls = runtime(t);
  const s = test.services;
  const project = await createProject(s);
  await s.settings.update('swarm', {
    memorySuggestionModels: { [project.id]: 'qwen3:4b' },
  });
  await memoryCommand(s, admin, {
    action: 'create',
    scope: 'project',
    projectId: project.id,
    title: 'Convention',
    body: 'second',
  });
  const pass = async () => {
    calls.length = 0;
    test.clock.advance(300_000);
    await s.queue.enqueue(
      { project: project.id, title: 'Build', prompt: 'Build' },
      { by: 'cli' }
    );
    const job = await s.queue.lease({ nodeId: 'node' });
    assert.ok(job);
    await s.queue.complete(job.id, job.leaseToken, { resultText: 'Use Node.' });
    // Each note has its own transaction, and this waits in line behind it.
    for (let i = 0; i < 20; i += 1) {
      await test.store.get('SELECT 1');
    }
    const result = await memoryCommand(s, admin, {
      action: 'list',
      status: 'pending',
      projectId: project.id,
    });
    assert.ok('items' in result && result.items);
    return result.items.map(item => item.body).toSorted();
  };

  for (let i = 0; i < 2; i += 1) {
    const waiting = await pass();
    assert.deepEqual(waiting, ['first', 'third']);
    assert.ok(calls.some(call => call.includes('system')));
  }
  assert.equal(warn.mock.callCount(), 0);
  await s.settings.update('swarm', { memoryTokens: 0 });
  await pass();
  assert.deepEqual(calls, []);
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

for (const path of [
  'lease',
  'review_context',
  'job_result',
  'auto-answer',
  'ancestor',
]) {
  it(`keeps personal review evidence out of suggestions via ${path}`, async t => {
    await using test = await createTestServices();
    const s = test.services;
    const project = await createProject(s);
    const person = await s.people.create({ name: 'Anna' });
    const calls = runtime(t);
    const input = { project: project.id, title: 'Build', prompt: 'Build' };
    const by = { by: 'cli' };
    const node = { nodeId: 'node' };
    const ancestor = await s.queue.enqueue(input, by);
    const first = await s.queue.lease(node);
    assert.ok(first);
    await s.queue.complete(ancestor.id, first.leaseToken, {
      resultText: 'ancestor report',
    });
    const target = await s.queue.enqueue(
      { ...input, parentId: ancestor.id },
      by
    );
    const work = await s.queue.lease(node);
    assert.ok(work);
    await s.queue.complete(target.id, work.leaseToken);
    await s.settings.update('swarm', {
      memoryEmbeddingModel: null,
      memorySuggestionModels: { [project.id]: 'qwen3:4b' },
    });
    await memoryCommand(
      s,
      { ...admin, via: 'web', personId: person.id },
      {
        action: 'create',
        scope: 'person',
        title: 'Build',
        body: 'orchid',
      }
    );
    const review = {
      ...input,
      kind: /** @type {const} */ ('review'),
      parentId: target.id,
    };
    await s.queue.enqueue(review, { by: 'web', personId: person.id });
    const prior = await s.queue.lease(node);
    assert.ok(prior);
    const context = await s.memories.context(prior);
    assert.match(context, /orchid/);
    const second = await s.people.create({ name: 'Ben' });
    const disclose = () =>
      test.store.run('INSERT INTO job_personal_context VALUES (?,?,?)', [
        path === 'ancestor' ? ancestor.id : prior.id,
        second.id,
        test.clock.now(),
      ]);
    const finish = () =>
      s.queue.complete(prior.id, prior.leaseToken, {
        resultText: 'orchid report',
      });
    if (path === 'lease') {
      await disclose();
      await finish();
    }
    await s.queue.enqueue(review, by);
    const sibling = await s.queue.lease(node);
    assert.ok(sibling);
    const child = {
      ...input,
      parentId: sibling.id,
      mode: /** @type {const} */ ('ro'),
    };
    const existing = await s.queue.enqueue(child, by);
    if (path === 'lease') {
      assert.match(sibling.prompt, /orchid report/);
    } else {
      await finish();
      await disclose();
      if (path === 'ancestor') {
        const result = await s.jobs.reviewContext(sibling.id);
        assert.equal(result.ancestors[0]?.text, 'ancestor report');
      } else if (path === 'auto-answer') {
        const answer = await s.requests.post({
          source: 'mcp',
          fromLabel: 'worker',
          jobId: sibling.id,
          text: 'What were the previous review findings?',
        });
        assert.match(answer.replies?.[0]?.text ?? '', /orchid report/);
      } else {
        const result = await s.jobs.reviewContext(
          sibling.id,
          path === 'job_result' ? prior.id : undefined
        );
        assert.equal(
          (result.selected ?? result.previous)?.text,
          'orchid report'
        );
      }
    }
    await s.queue.complete(sibling.id, sibling.leaseToken, {
      resultText: 'derived from orchid',
    });
    await setImmediate();
    const visible = await memoryCommand(
      s,
      { actor: 'reader', via: 'token', role: 'observer' },
      {
        action: 'list',
        status: 'pending',
        projectId: project.id,
      }
    );
    assert.ok('items' in visible);
    assert.deepEqual(visible.items, []);
    assert.equal(calls.length, 0);
    const later = await s.queue.enqueue(child, by);
    for (const job of [sibling, existing, later]) {
      const rows = await test.store.all(
        'SELECT person_id FROM job_personal_context WHERE job_id=?',
        [job.id]
      );
      assert.deepEqual(
        new Set(rows.map(row => row.person_id)),
        new Set([person.id, second.id])
      );
    }
  });
}

it('keeps reports derived by the legacy review reader out of project suggestions', async t => {
  await using test = await createTestServices();
  const s = test.services;
  const calls = runtime(t);
  const project = await createProject(s);
  const by = { by: 'cli' };
  const node = { nodeId: 'node' };
  const input = { project: project.id, title: 'Build', prompt: 'Build' };
  const target = await s.queue.enqueue(input, by);
  const work = await s.queue.lease(node);
  assert.ok(work);
  await s.queue.complete(target.id, work.leaseToken);
  const review = {
    ...input,
    kind: /** @type {const} */ ('review'),
    parentId: target.id,
  };
  const original = await s.queue.enqueue(review, by);
  const first = await s.queue.lease(node);
  assert.ok(first);
  await s.queue.complete(original.id, first.leaseToken, {
    resultText: 'orchid report',
  });
  const derived = await s.queue.enqueue(review, by);
  const second = await s.queue.lease(node);
  assert.ok(second);
  assert.match(second.prompt, /orchid report/);
  const descendant = await s.queue.enqueue(
    { ...input, mode: 'ro', parentId: derived.id },
    by
  );
  // Record the original disclosure after leasing the sibling to reproduce the
  // legacy reader, which returned the report without recording its provenance.
  const owner = await s.people.create({ name: 'Anna' });
  await test.store.run('INSERT INTO job_personal_context VALUES (?,?,?)', [
    original.id,
    owner.id,
    test.clock.now(),
  ]);
  await s.queue.complete(derived.id, second.leaseToken, {
    resultText: 'derived orchid report',
  });
  const child = await s.queue.lease(node);
  assert.equal(child?.id, descendant.id);
  await s.queue.complete(child.id, child.leaseToken);

  await test.store.run(
    "DELETE FROM schema_migrations WHERE id = '037_review_report_privacy'"
  );
  await migrate(test.store);
  const childContext = await test.store.get(
    'SELECT job_id FROM job_personal_context WHERE job_id=?',
    [descendant.id]
  );

  await s.settings.update('swarm', {
    memorySuggestionModels: { [project.id]: 'qwen3:4b' },
  });
  const latest = await s.queue.enqueue(review, by);
  const third = await s.queue.lease(node);
  assert.ok(third);
  assert.match(third.prompt, /derived orchid report/);
  await s.queue.complete(latest.id, third.leaseToken, {
    resultText: 'summary of derived orchid report',
  });
  await setImmediate();
  const visible = await memoryCommand(
    s,
    { actor: 'reader', via: 'token', role: 'observer' },
    { action: 'list', status: 'pending', projectId: project.id }
  );
  assert.ok('items' in visible);
  assert.deepEqual(visible.items, []);
  assert.equal(calls.length, 0);
  assert.ok(childContext);
});
