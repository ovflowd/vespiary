import assert from 'node:assert/strict';
import { it } from 'node:test';

import { conflictLines } from '../conflict-lines.mjs';
import { parsePatch, replayPatches } from '../patch.mjs';

it('matches occurrences across line endings and preserves every displayed character', () => {
  const main = 'shared\r\nleft\nleft';
  const incoming = 'shared\nright';
  const resolution = 'shared\nleft\nright\nleft\nleft\n  right';
  const runs = conflictLines({ main, incoming, resolution });
  assert.deepEqual(
    runs.map(side => side.map(run => run.text).join('')),
    [main, incoming, resolution]
  );
  assert.deepEqual(
    runs[2].map(run => run.source),
    ['Both', 'Target', 'Work', 'Target', 'New']
  );
});

it('distinguishes no proposal from a deletion and handles large runs', () => {
  const main = '\n'.repeat(25000);
  assert.deepEqual(conflictLines({ main }), [
    [{ source: 'Target', text: main }],
    [],
  ]);
  assert.deepEqual(conflictLines({ main, incoming: main, resolution: '' }), [
    [{ source: 'Removed', text: main }],
    [{ source: 'Removed', text: main }],
    [],
  ]);
});

it('keeps repeated files in commit order and ignores header lookalikes in hunks', () => {
  const patch =
    'diff --git a/a file b/a file\n--- a/a file\n+++ b/a file\n@@ -1 +1 @@\n-commit aabbcc earlier\n+diff --git a/x b/y\n';
  const files = replayPatches(
    `commit abc1234 one\n\n${
      patch
    }diff --git a/image b/image\nBinary files a/image and b/image differ\ncommit abc5678 two\n\n${
      patch
    }`
  );
  assert.deepEqual(
    files.map(f => [f.commit, f.path, f.binary]),
    [
      ['abc1234 one', 'a file', false],
      ['', 'image', true],
      ['abc5678 two', 'a file', false],
    ]
  );
  assert.deepEqual(
    parsePatch(files[0].patch).map(line => line.kind),
    ['hunk', 'delete', 'add']
  );
});

it('shows patch fragments without inventing line numbers', () => {
  assert.deepEqual(parsePatch('-old\n+new\n kept'), [
    { kind: 'delete', old: null, new: null, text: 'old' },
    { kind: 'add', old: null, new: null, text: 'new' },
    { kind: 'context', old: null, new: null, text: 'kept' },
  ]);
  assert.deepEqual(parsePatch('--- a/file\n+++ b/file\n'), []);
});
