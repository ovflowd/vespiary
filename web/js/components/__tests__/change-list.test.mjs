import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ChangeList, writeLines } from '../change-list.mjs';
import { elements } from './element-children.mjs';

/**
 * The children of a rendered node, nested lists flattened, nulls dropped.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} Its children, text included
 */
const children = node =>
  [node.props.children].flat(Infinity).filter(child => child !== null);

describe('ChangeList', () => {
  const lines = writeLines({
    changes: Array.from({ length: 12 }, (_, index) => ({
      path: `page-${index}.html`,
      action: index === 0 ? 'delete' : 'add',
    })),
    skipped: [{ path: 'hero.mp4', reason: 'excluded by the project' }],
  });

  it('scrolls a long list in a named region that takes focus', () => {
    const region = /** @type {any} */ (
      ChangeList({ lines, label: 'Files of P4MX' })
    );
    assert.equal(region.type, 'div');
    assert.equal(region.props.role, 'region');
    assert.equal(region.props.tabindex, '0');
    assert.equal(region.props['aria-label'], 'Files of P4MX: 13 files');
    const [list] = elements(region);
    assert.equal(list.type, 'ul');
    assert.equal(list.props['aria-label'], undefined, 'named once');
    assert.equal(elements(list).length, 13);
  });

  it('keeps a space between the verb and the path, and before a note', () => {
    const [list] = elements(ChangeList({ lines, label: 'Files' }));
    const items = elements(list);
    const first = children(items[0]);
    assert.equal(first[1], ' ');
    assert.equal(first[2].type, 'code');
    const skipped = children(items.at(-1));
    assert.equal(skipped.at(-2), ' ');
    assert.equal(skipped.at(-1).type, 'span');
  });

  it('marks what hides or reorders a path', () => {
    const [item] = elements(
      ChangeList({ lines: [{ path: 'a\u202egnp\n.sh' }], label: 'Files' })
    );
    const code = children(item).find(child => child?.type === 'code');

    assert.equal(code.props.children, 'a\ufffdgnp\ufffd.sh');
  });

  it('shows a short list as a plain named list', () => {
    const list = /** @type {any} */ (
      ChangeList({ lines: lines.slice(0, 2), label: 'Files' })
    );
    assert.equal(list.type, 'ul');
    assert.equal(list.props['aria-label'], 'Files: 2 files');
    assert.equal(list.props.role, undefined);
  });
});
