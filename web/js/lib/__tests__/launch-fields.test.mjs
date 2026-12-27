import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  assignments,
  environmentEdit,
  environmentRows,
} from '../launch-fields.mjs';

it('keeps literal values, empty values and malformed lines for correction', () => {
  assert.deepEqual(assignments(' A= x=y  \r\n\nB=\nmissing\n=unknown\n'), [
    ['A', ' x=y  '],
    ['B', ''],
    ['', 'missing'],
    ['', 'unknown'],
  ]);
});

it('retains invalid pasted rows without overwriting existing names', () => {
  const value = { A: 'old' };
  const saved = Object.entries(value);
  const items = assignments('A=old\nA=new\n2BAD=test');
  const { pending, next } = environmentEdit(items, ['', ''], saved, false);
  assert.deepEqual(next, value);
  const { errors, rows } = environmentRows(next, pending, false);
  assert.deepEqual(rows.slice(0, -1), items);
  assert.equal(errors[0], undefined);
  assert.match(errors[1] ?? '', /already/);
  assert.match(errors[2] ?? '', /letters/);
  const valid = environmentEdit(
    assignments('A=old\nB=new\nGOOD=test'),
    ['', ''],
    saved,
    false
  );
  assert.deepEqual(valid, {
    pending: '',
    next: { A: 'old', B: 'new', GOOD: 'test' },
  });
});

it('keeps a pending rename separate from value edits and respects MCP name rules', () => {
  const saved = Object.entries({ A: 'original', B: 'second' });
  const renamed = assignments('B=updated\nB=second');
  const { pending, next } = environmentEdit(
    renamed,
    ['lower', ''],
    saved,
    true
  );
  assert.deepEqual(next, { A: 'updated', B: 'second' });
  assert.ok(!pending.includes('updated'));
  const { errors } = environmentRows(next, pending, true);
  assert.match(errors[0] ?? '', /already/);
  assert.match(errors[2] ?? '', /uppercase/);
  assert.equal(environmentRows(next, pending, false).errors[2], undefined);
});

it('accepts names that coincide with object properties', () => {
  const items = assignments('constructor=one\n__proto__=two');
  const edit = environmentEdit(items, ['', ''], [], false);
  assert.deepEqual(Object.entries(edit.next), items);
  assert.equal(edit.pending, '');
});
