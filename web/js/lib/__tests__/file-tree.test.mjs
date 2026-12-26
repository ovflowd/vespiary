import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildTree, treeFiles, treeRows } from '../file-tree.mjs';
import { noLinesReason, parsePatch } from '../patch.mjs';

/** @import { TreeRow } from '../file-tree.mjs' */

const FILES = [
  { path: 'sitemap.xml', status: 'modify', additions: 1, deletions: 0 },
  { path: 'pricing/styles/a.css', status: 'add', additions: 4, deletions: 0 },
  {
    path: 'pricing/styles/b.css',
    status: 'delete',
    additions: 0,
    deletions: 3,
  },
  { path: 'pricing/index.html', status: 'modify', additions: 2, deletions: 1 },
  { path: 'deep/one/two/x.txt', status: 'add', additions: 1, deletions: 0 },
  {
    path: 'docs/new.md',
    status: 'rename',
    oldPath: 'docs/old.md',
    additions: 0,
    deletions: 0,
  },
];

/**
 * Each row as its indent and name.
 *
 * @param {TreeRow[]} rows - The rows
 * @returns {string[]} The rows
 */
const shown = rows =>
  rows.map(row => `${'  '.repeat(row.level - 1)}${row.node.name}`);

describe('file tree', () => {
  it('puts folders first, merges single-folder runs, and adds up counts', () => {
    const root = buildTree(FILES);
    assert.deepEqual(shown(treeRows(root)), [
      'deep/one/two',
      '  x.txt',
      'docs',
      '  new.md',
      'pricing',
      '  styles',
      '    a.css',
      '    b.css',
      '  index.html',
      'sitemap.xml',
    ]);
    const pricing = root.children.find(node => node.path === 'pricing');
    assert.deepEqual(
      [pricing?.files, pricing?.additions, pricing?.deletions],
      [3, 6, 4]
    );
    assert.equal(root.files, FILES.length);
  });

  it('gives each row its level, place and parent', () => {
    const rows = treeRows(buildTree(FILES));
    const css = rows.find(row => row.node.path === 'pricing/styles/b.css');
    assert.deepEqual(
      [css?.level, css?.position, css?.size, css?.parent],
      [3, 2, 2, 'pricing/styles']
    );
    const merged = rows.find(row => row.node.path === 'deep/one/two/x.txt');
    assert.equal(merged?.parent, 'deep/one/two');
  });

  it('hides the files of a closed folder', () => {
    const rows = treeRows(buildTree(FILES), {
      closed: new Set(['pricing']),
    });
    assert.ok(rows.some(row => row.node.path === 'pricing'));
    assert.ok(!rows.some(row => row.node.path.startsWith('pricing/')));
  });

  it('filters by path or old path, case ignored, with their folders', () => {
    const root = buildTree(FILES);
    const css = treeRows(root, { filter: 'CSS' });
    assert.deepEqual(shown(css), [
      'pricing',
      '  styles',
      '    a.css',
      '    b.css',
    ]);
    const folded = treeRows(root, {
      filter: 'CSS',
      closed: new Set(['pricing/styles']),
    });
    assert.deepEqual(shown(folded), ['pricing', '  styles']);
    const moved = treeRows(root, { filter: 'old.md' });
    assert.deepEqual(shown(moved), ['docs', '  new.md']);
    assert.deepEqual(treeRows(root, { filter: 'nothing' }), []);
  });

  it('lists the files in the order it shows them', () => {
    assert.deepEqual(
      treeFiles(buildTree(FILES)).map(node => node.path),
      [
        'deep/one/two/x.txt',
        'docs/new.md',
        'pricing/styles/a.css',
        'pricing/styles/b.css',
        'pricing/index.html',
        'sitemap.xml',
      ]
    );
  });

  it('is empty without files', () => {
    assert.deepEqual(treeRows(buildTree([])), []);
  });
});

describe('parsePatch', () => {
  it('numbers old and new lines across hunks and skips the header', () => {
    const lines = parsePatch(
      [
        'diff --git a/x b/x',
        '--- a/x',
        '+++ b/x',
        '@@ -1,2 +1,2 @@ top',
        ' keep',
        '-old',
        '+new',
        '@@ -10 +10,2 @@',
        '+++ added',
        ' ten',
        '\\ No newline at end of file',
        '',
      ].join('\n')
    );
    assert.deepEqual(
      lines.map(line => [line.kind, line.old, line.new, line.text]),
      [
        ['hunk', null, null, '@@ -1,2 +1,2 @@ top'],
        ['context', 1, 1, 'keep'],
        ['delete', 2, null, 'old'],
        ['add', null, 2, 'new'],
        ['hunk', null, null, '@@ -10 +10,2 @@'],
        ['add', null, 10, '++ added'],
        ['context', 10, 11, 'ten'],
        ['note', null, null, '\\ No newline at end of file'],
      ]
    );
  });

  it('has no lines for an empty patch or one with no hunk', () => {
    assert.deepEqual(parsePatch(''), []);
    assert.deepEqual(parsePatch('diff --git a/x b/x\nold mode 100644\n'), []);
  });
});

describe('noLinesReason', () => {
  it('tells a move, an empty file and a mode change apart', () => {
    const head = 'diff --git a/a.md b/b.md\n';
    assert.equal(
      noLinesReason(
        `${head}similarity index 100%\nrename from a.md\nrename to b.md\n`
      ),
      'Moved with no changes.'
    );
    assert.equal(
      noLinesReason(`${head}new file mode 100644\nindex 0000000..e69de29\n`),
      'Empty file: no lines to show.'
    );
    assert.equal(
      noLinesReason(`${head}deleted file mode 100644\n`),
      'Empty file: no lines to show.'
    );
    assert.equal(
      noLinesReason(`${head}old mode 100644\nnew mode 100755\n`),
      'No line changes: only the file mode differs.'
    );
    assert.equal(noLinesReason(''), 'No line changes.');
  });
});
