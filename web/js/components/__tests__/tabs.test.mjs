import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { markOverflow, Tabs } from '../tabs.mjs';

/**
 * A tab list scrolled to a point.
 *
 * @param {number} scrollLeft - How far it is scrolled
 * @param {number} scrollWidth - The width of its tabs
 * @returns {any} The list
 */
const list = (scrollLeft, scrollWidth) => ({
  scrollLeft,
  scrollWidth,
  clientWidth: 300,
  dataset: /** @type {Record<string, string>} */ ({}),
});

describe('markOverflow', () => {
  it('marks no end of tabs that fit', () => {
    const tabs = list(0, 300);
    tabs.dataset.more = 'end';
    markOverflow(tabs);
    assert.equal(tabs.dataset.more, undefined);
  });

  it('marks only the ends the tabs scroll past', () => {
    const cases = [
      { scrollLeft: 0, more: 'end' },
      { scrollLeft: 150, more: 'start end' },
      { scrollLeft: 300, more: 'start' },
    ];
    for (const { scrollLeft, more } of cases) {
      const tabs = list(scrollLeft, 600);
      markOverflow(tabs);
      assert.equal(tabs.dataset.more, more);
    }
  });
});

describe('Tabs', () => {
  it('renders one direct button per horizontal tab with or without groups', () => {
    for (const group of [undefined, 'Settings']) {
      const tabs = ['first', 'second'].map(id => ({ id, label: id, group }));
      const tabList = Tabs({
        tabs,
        value: 'second',
        label: 'Sections',
        onChange: () => {},
      });
      const buttons = tabList.props.children;
      assert.equal(buttons.length, tabs.length);
      for (const [index, tab] of tabs.entries()) {
        assert.equal(buttons[index].type, 'button');
        assert.equal(buttons[index].props['data-tab'], tab.id);
      }
    }
  });
});
