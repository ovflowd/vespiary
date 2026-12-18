import assert from 'node:assert/strict';
import { it } from 'node:test';

import { nodes, renderer } from './nodes.mjs';

const Stateful = () => assert.fail('requires a browser renderer');

it('visits nested children in order and leaves stateful components uncalled', () => {
  const label = { type: 'label', props: { children: 'Name' } };
  const field = { type: Stateful, props: { children: [false, [label]] } };
  const Wrapper = () => [null, field, 'text'];
  const tree = { type: Wrapper, props: {} };
  assert.deepEqual(nodes(tree), [tree]);

  const expand = renderer(type => type === Wrapper);
  assert.deepEqual(nodes(expand(tree)), [field, label]);
  assert.deepEqual(nodes(tree), [tree]);
});
