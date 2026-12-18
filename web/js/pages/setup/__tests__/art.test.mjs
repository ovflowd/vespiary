import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DoneArt, hexPoints, StepArt } from '../art.mjs';

/**
 * Expands a tree of the html tag's output: calls every function component, so
 * only elements are left. The drawings use no hooks.
 *
 * @param {any} node - A node
 * @returns {any[]} The elements, flattened in document order
 */
const elements = node => {
  if (node === null || node === undefined || typeof node !== 'object') {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(elements);
  }

  if (typeof node.type === 'function') {
    return elements(node.type(node.props));
  }

  return [node, ...elements(node.props?.children)];
};

/**
 * The states of the last step's cells.
 *
 * @param {{ burst?: boolean }} props - The drawing's props
 * @returns {string[]} Each cell's state
 */
const doneStates = props =>
  elements(DoneArt(props))
    .filter(element => element.props?.class?.split(' ').includes('art-cell'))
    .map(cell => cell.props['data-state']);

/**
 * How many rays the last step's drawing bursts with.
 *
 * @param {{ burst?: boolean }} props - The drawing's props
 * @returns {number} The rays
 */
const doneRays = props =>
  elements(DoneArt(props)).filter(element => element.props?.class === 'art-ray')
    .length;

const SCENES = [
  'welcome',
  'code',
  'passkey',
  'providers',
  'accounts',
  'project',
  'messaging',
  'people',
  'done',
  'almost',
];

describe('setup drawings', () => {
  it('draws a pointy-top hexagon', () => {
    assert.equal(hexPoints(10), '0,-10 8.7,-5 8.7,5 0,10 -8.7,5 -8.7,-5');
    assert.equal(hexPoints(2, 5, 5).split(' ')[0], '5,3');
  });

  it('has a scene for every step, each hidden from assistive technology', () => {
    for (const scene of SCENES) {
      const [svg] = elements(StepArt({ scene }));
      assert.equal(svg?.type, 'svg', scene);
      assert.equal(svg.props['aria-hidden'], 'true', scene);
      assert.equal(svg.props.focusable, 'false', scene);
      const texts = elements(svg).filter(element => element.type === 'text');
      assert.deepEqual(texts, [], `${scene}: no text in a drawing`);
    }
  });

  it('draws nothing for an unknown scene', () => {
    assert.equal(StepArt({ scene: 'nope' }), null);
  });

  it('fills the last cell and bursts only when asked', () => {
    assert.deepEqual(doneStates({}), ['done']);
    assert.equal(doneRays({}), 8);
    assert.deepEqual(doneStates({ burst: false }), ['current']);
    assert.equal(doneRays({ burst: false }), 0);
  });
});
