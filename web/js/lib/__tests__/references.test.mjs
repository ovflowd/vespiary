import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { inlineReferences } from '../../components/reference-inline.mjs';
import { referenceQuery, referenceText } from '../references.mjs';

/** @import { VNode } from 'preact' */

describe('chat reference tokens', () => {
  it('finds the token at the caret and shares plain-text wire representations', () => {
    assert.deepEqual(referenceQuery('Fix org/repo#12 next', 15), {
      start: 4,
      end: 15,
      search: { q: '12', repo: 'org/repo', kind: undefined },
    });
    assert.equal(referenceQuery('Look up !33', 11)?.search.kind, 'pull');
    assert.equal(referenceQuery('@Ali', 4)?.search.kind, 'person');
    assert.equal(referenceQuery('/help', 5), null);
    assert.equal(referenceQuery('alice@example.com', 10), null);
    assert.equal(
      referenceText({
        id: 'pe_test',
        title: 'Alice',
        url: '#/profile/pe_test',
      }),
      '@pe_test'
    );
  });

  it('renders hostile inline text as strings and only recognizes safe URL schemes', () => {
    const hostile = '<img src=x onerror=alert(1)> javascript:alert(2)';
    assert.deepEqual(inlineReferences(hostile, true), [hostile]);
    const nodes = inlineReferences(
      'Look https://github.com/acme/demo/issues/1, done',
      true
    );
    assert.equal(nodes.length, 3);
    const item = /** @type {VNode} */ (nodes[1]);
    assert.equal(item.props.refText, 'https://github.com/acme/demo/issues/1');
    assert.equal(nodes[2], ', done');
  });
});
