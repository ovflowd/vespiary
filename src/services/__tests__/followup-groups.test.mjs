import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

it('pages stable review sites without crossing classes, sources, projects, privacy or dispositions', async t => {
  await using db = await createTestServices();
  const { projects, followups } = db.services;
  const project = await projects.create({
    name: 'one',
    sourceKind: 'git',
    source: 'https://github.com/example/one.git',
  });
  const other = await projects.create({
    name: 'two',
    sourceKind: 'git',
    source: 'https://github.com/example/two.git',
  });
  const scope = { projects: null, private: true };
  /** @param {string} id - Independent work item
   * @param {Record<string,any>} [options] - Differences from the first report */
  async function add(id, options = {}) {
    const finding = {
      class: options.category ?? 'logic',
      severity: options.severity ?? 'low',
      suggestion: options.text ?? 'fix',
      location: {
        file: options.file ?? 'app.js',
        symbol: options.symbol ?? 'save',
        line: options.line ?? 10,
      },
    };
    await db.store.run(
      `INSERT INTO review_followups
    (id, project_id, work_id, review_id, head, source_digest, fingerprint, finding, reason, created_at, seen_at, works, private_context,dismissed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,'work',?,?)`,
      [
        id,
        options.project ?? project.id,
        id,
        'review',
        'head',
        options.source ?? 'original',
        id,
        JSON.stringify(finding),
        'minor',
        1,
        options.private ?? 0,
        options.dismissed ?? null,
      ]
    );
  }
  await add('a');
  await add('b', { line: 15, severity: 'high', text: 'Retry 10%_!' });
  await add('c', { category: 'docs' });
  await add('d', { file: 'other, "quoted".js' });
  await add('e', { symbol: 'edit' });
  await add('f', { source: 'changed' });
  await add('g', { private: 1 });
  await add('h', { project: other.id });
  await add('i', { dismissed: 1 });
  await add('j', { symbol: '' });
  await add('k', { symbol: '', line: 11 });
  await add('l', { symbol: '' });
  const first = await followups.groups(scope, { limit: 1 });
  assert.equal(first.total, 9);
  assert.deepEqual(first.items[0].selection?.toSorted(), ['a', 'b']);
  const expanded = await followups.groups(scope, { limit: 1, groupId: 'a' });
  assert.deepEqual(
    expanded.items.map(i => i.id),
    ['a', 'b']
  );
  assert.deepEqual(first.counts, { Open: 11, Dismissed: 1 });
  const last = await followups.groups(scope, { limit: 2, offset: 7 });
  assert.deepEqual(
    last.items.map(i => i.groupId),
    ['j', 'k']
  );
  const filtered = await followups.groups(scope, {
    limit: 1,
    search: ' RETRY 10%_! ',
    severity: 'high',
  });
  assert.equal(filtered.total, 1);
  assert.deepEqual(
    filtered.items.map(i => [i.id, i.matches]),
    [
      ['b', true],
      ['a', false],
    ]
  );
  const restricted = await followups.groups(
    { projects: [project.id] },
    { limit: 1, grouped: 'selection', category: 'logic' }
  );
  assert.deepEqual(restricted.items.flatMap(i => i.selection).toSorted(), [
    'a',
    'b',
    'd',
    'e',
    'f',
    'j',
    'k',
    'l',
  ]);
  for (const [mode, items, expected] of /** @type {const} */ ([
    ['page', first.items, { a: 'app.js:10', b: 'app.js:15' }],
    [
      'selection',
      restricted.items.filter(i => i.id === 'a'),
      {
        a: 'app.js:10',
        b: 'app.js:15',
        d: 'other, "quoted".js:10',
        e: 'app.js:10',
        j: 'app.js:10',
        k: 'app.js:11',
        l: 'app.js:10',
      },
    ],
  ])) {
    await t.test(`returns each finding's site for grouped=${mode}`, () => {
      assert.deepEqual(
        items.map(i => i.selectionSites),
        [expected]
      );
    });
  }
});

it('limits a 5000-finding registry to the requested groups', async t => {
  await using db = await createTestServices();
  const project = await db.services.projects.create({
    name: 'large',
    sourceKind: 'git',
    source: 'https://github.com/example/large.git',
  });
  await db.store.run(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<5000)
  INSERT INTO review_followups (id,project_id,work_id,review_id,head,source_digest,fingerprint,finding,reason,created_at,seen_at,works,private_context)
  SELECT CAST(n AS TEXT),?,CAST(n AS TEXT),'review','head','source',CAST(n AS TEXT),
  '{"class":"logic","severity":"low","location":{"file":"app.js","symbol":"save' || (n%2500) || '","line":10}}','minor',1,1,'work',0 FROM seq`,
    [project.id]
  );
  const start = performance.now();
  const page = await db.services.followups.groups(
    { projects: null },
    { limit: 25, offset: 2200 }
  );
  t.diagnostic(`5000 findings: ${Math.round(performance.now() - start)} ms`);
  assert.equal(page.total, 2500);
  assert.equal(page.items.length, 25);
  assert.equal(page.items.flatMap(i => i.selection).length, 50);
});
