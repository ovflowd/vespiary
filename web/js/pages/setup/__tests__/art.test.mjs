import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DoneArt, hexPoints, Nest, StepArt } from '../art.mjs';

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

  it('gives the nest one cell per step, in each step’s state', () => {
    const states = /** @type {const} */ ({
      passkey: 'done',
      providers: 'done',
      accounts: 'skipped',
      project: 'current',
      messaging: 'todo',
      people: 'todo',
      done: 'todo',
    });
    const cells = elements(Nest({ states, current: 'project' })).filter(
      element => element.props?.class?.split(' ').includes('art-cell')
    );
    assert.deepEqual(
      cells.map(cell => cell.props['data-state']),
      ['done', 'done', 'skipped', 'current', 'todo', 'todo', 'todo']
    );
  });

  it('rings only the current step’s cell, done or not', () => {
    const states = /** @type {const} */ ({
      passkey: 'done',
      providers: 'done',
      accounts: 'done',
      project: 'todo',
      messaging: 'todo',
      people: 'todo',
      done: 'todo',
    });
    const rings = elements(Nest({ states, current: 'accounts' })).filter(
      element => element.props?.class === 'art-ring'
    );
    assert.equal(rings.length, 1);
  });

  it('draws the last step as setup stands, bursting only when asked', () => {
    const states = /** @type {const} */ ({
      passkey: 'done',
      providers: 'skipped',
      accounts: 'done',
      project: 'done',
      messaging: 'todo',
      people: 'todo',
      done: 'current',
    });
    const drawn = elements(DoneArt({ states, burst: false }));
    const cells = drawn.filter(element =>
      element.props?.class?.split(' ').includes('art-cell')
    );
    assert.deepEqual(
      cells.map(cell => cell.props['data-state']),
      ['done', 'skipped', 'done', 'done', 'todo', 'todo', 'current']
    );
    assert.equal(
      drawn.filter(element => element.props?.class === 'art-ray').length,
      0
    );
    const rays = elements(DoneArt({ states })).filter(
      element => element.props?.class === 'art-ray'
    );
    assert.equal(rays.length, 8);
  });
});
