import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  collapseWhitespace,
  namesById,
  quoteData,
  truncate,
} from '../text.mjs';

describe('text helpers', () => {
  it('truncates with an ellipsis', () => {
    assert.equal(truncate('abcdef', 4), 'abc…');
    assert.equal(truncate('abc', 4), 'abc');
  });

  it('collapses whitespace', () => {
    assert.equal(collapseWhitespace('  a\n\tb  c '), 'a b c');
  });

  it('quotes foreign text on one visible line and gives it back', () => {
    assert.equal(quoteData('plain text, "é" 👍'), '"plain text, \\"é\\" 👍"');
    const text =
      'a"\n\r\t\u0085\u2028\u2029\u202e\u2066\u200b\u00ad\ufeff\u3164\u{e0041}b\\';
    const quoted = quoteData(text);
    assert.match(quoted, /^[\x20-\x7e]+$/, 'nothing breaks the line or hides');
    assert.equal(JSON.parse(quoted), text);
    assert.deepEqual(JSON.parse(quoteData({ note: text })), { note: text });
  });

  it('maps ids to names', () => {
    assert.deepEqual(
      namesById([{ id: 'p_1', name: 'web' }]),
      new Map([['p_1', 'web']])
    );
  });
});
