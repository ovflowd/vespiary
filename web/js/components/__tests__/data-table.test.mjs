import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DataTable } from '../ui/data-table.mjs';

describe('DataTable', () => {
  it('DataTable sits in a card of its own when asked', () => {
    const plain = /** @type {any} */ (
      DataTable({ caption: 'Jobs', columns: ['Job'], children: null })
    );
    const card = /** @type {any} */ (
      DataTable({
        caption: 'Jobs',
        columns: ['Job'],
        card: true,
        children: null,
      })
    );
    assert.equal(plain.props.class, 'table-wrap');
    assert.equal(card.props.class, 'card flush table-wrap');
  });
});
