import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { textPieces } from '../../__tests__/nodes.mjs';
import { Meter } from '../ui/meter.mjs';
import { ShareBar } from '../ui/share-bar.mjs';

describe('ShareBar', () => {
  it('names the bar for screen readers only and shows the percentage', () => {
    const node = /** @type {any} */ (
      ShareBar({ label: 'Share of claude-opus-5', value: 25 })
    );
    assert.deepEqual(textPieces(node), ['25%']);
    const [bar] = [node.props.children].flat();
    assert.equal(bar.type, 'progress');
    assert.equal(bar.props['aria-label'], 'Share of claude-opus-5');
    assert.equal(bar.props.value, 25);
  });

  it('never turns high like a load meter does', () => {
    const full = /** @type {any} */ (ShareBar({ label: 'all', value: 100 }));
    const load = /** @type {any} */ (Meter({ label: 'CPU', value: 95 }));
    assert.equal(full.props.class, 'portion-bar');
    assert.match(load.props.class, /\bhigh\b/);
  });
});
