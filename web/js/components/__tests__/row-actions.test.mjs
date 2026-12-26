import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ActionsCell } from '../row-actions.mjs';
import { elements } from './element-children.mjs';

describe('ActionsCell', () => {
  it('ActionsCell lays its buttons out in a .row-actions box inside the cell', () => {
    const cell = /** @type {any} */ (ActionsCell({ children: 'Retry' }));
    assert.equal(cell.type, 'td');
    assert.equal(cell.props.class, 'actions-cell');
    const [box] = elements(cell);
    assert.equal(box.props.class, 'row-actions control-row');
    assert.equal(box.props['data-size'], 'small');
  });
});
