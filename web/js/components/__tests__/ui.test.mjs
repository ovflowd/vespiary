import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Meter, ShareBar } from '../ui.mjs';

/**
 * Every text child of a rendered tree, in order.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {string[]} The text pieces
 */
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (typeof node !== 'object') {
    return [String(node)];
  }

  return [node.props?.children].flat().flatMap(texts);
};

describe('ShareBar', () => {
  it('names the bar for screen readers only and shows the percentage', () => {
    const node = /** @type {any} */ (
      ShareBar({ label: 'Share of claude-opus-5', value: 25 })
    );
    assert.deepEqual(texts(node), ['25%']);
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
