import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classes, html } from '../html.mjs';

/**
 * @param {any} node
 * @returns {any[]} The untyped template children flattened into a single list.
 */
const children = node => [node.props.children].flat();

describe('html tag', () => {
  it('a line break between text and a tag or expression renders as a space', () => {
    const version = 3;
    const node = html`<p>
      Version ${version} of the agents that
      <strong>do the work</strong>
      in parallel.
    </p>`;
    const parts = children(node);
    assert.equal(parts[0], 'Version ');
    assert.equal(parts[1], 3);
    assert.equal(parts[2], ' of the agents that ');
    assert.equal(parts[3].type, 'strong');
    assert.equal(parts[4], ' in parallel.');
  });

  it('a closing or self-closing tag followed by text on the next line keeps the space', () => {
    const node = html`<p>
      Run <code>a</code> or <br />
      b
    </p>`;
    assert.deepEqual(
      children(node).filter(child => typeof child === 'string'),
      ['Run ', ' or ', ' b']
    );
  });

  it('indentation between tags and expressions adds no text', () => {
    const node = html`<ul>
      <li>one</li>
      ${html`<li>two</li>`}
      <li>three</li>
    </ul>`;
    assert.deepEqual(
      children(node).map(child => child.type),
      ['li', 'li', 'li']
    );
  });

  it('attributes split over lines still parse', () => {
    const node = html`<input type="text" value=${'x'} placeholder="y" />`;
    assert.deepEqual(node.props, {
      type: 'text',
      value: 'x',
      placeholder: 'y',
    });
  });
});

describe('classes', () => {
  it('joins the names that apply and drops the rest', () => {
    assert.equal(
      classes('card', false, 'flush', null, undefined, ''),
      'card flush'
    );
  });

  it('gives no attribute at all when no name applies', () => {
    assert.equal(classes(false, undefined), undefined);
  });
});
