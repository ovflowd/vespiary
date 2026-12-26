import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FilterBar } from '../list-controls.mjs';

describe('list controls', () => {
  it('FilterBar is a labelled group, or a search form when it submits', () => {
    const live = /** @type {any} */ (FilterBar({ children: null }));
    const form = /** @type {any} */ (
      FilterBar({
        label: 'Audit log filters',
        onSubmit: () => {},
        children: null,
      })
    );
    assert.equal(live.type, 'div');
    assert.equal(live.props.role, 'group');
    assert.equal(live.props['aria-label'], 'Filters');
    assert.equal(form.type, 'form');
    assert.equal(form.props.role, 'search');
    assert.equal(form.props['aria-label'], 'Audit log filters');
  });

  it('FilterBar applies its form without leaving the page', () => {
    let applied = 0;
    const form = /** @type {any} */ (
      FilterBar({ onSubmit: () => applied++, children: null })
    );
    let prevented = false;
    form.props.onSubmit({ preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    assert.equal(applied, 1);
  });
});
