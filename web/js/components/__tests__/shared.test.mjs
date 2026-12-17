import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CopyValue } from '../buttons.mjs';
import { KeyValues } from '../key-values.mjs';
import { FilterBar, Pager } from '../list-controls.mjs';
import { LogBox } from '../log-box.mjs';
import { Notice } from '../notice.mjs';
import { ActionsCell } from '../row-actions.mjs';
import { DataTable } from '../ui.mjs';

/**
 * The element children of a rendered node, text dropped.
 *
 * @param {any} node - A node of the html tag's output
 * @returns {any[]} Its element children
 */
const elements = node =>
  [node?.props?.children]
    .flat(Infinity)
    .filter(child => child && typeof child === 'object');

describe('Notice', () => {
  it('is tinted by its tone, the info tint being the plain box', () => {
    const info = /** @type {any} */ (Notice({ children: 'x' }));
    const warn = /** @type {any} */ (Notice({ tone: 'warn', class: 'row' }));
    assert.equal(info.props.class, 'notice');
    assert.equal(warn.props.class, 'notice warn row');
  });

  it('is a live region only when asked, and shows its title first', () => {
    const quiet = /** @type {any} */ (Notice({ children: 'x' }));
    const alert = /** @type {any} */ (
      Notice({ tone: 'danger', role: 'alert', title: 'Last error' })
    );
    assert.equal(quiet.props.role, undefined);
    assert.equal(alert.props.role, 'alert');
    const [title] = elements(alert);
    assert.equal(title.type, 'strong');
    assert.equal(title.props.children, 'Last error');
  });
});

describe('table pieces', () => {
  it('ActionsCell lays its buttons out in a .row-actions box inside the cell', () => {
    const cell = /** @type {any} */ (ActionsCell({ children: 'Retry' }));
    assert.equal(cell.type, 'td');
    assert.equal(cell.props.class, 'actions-cell');
    const [box] = elements(cell);
    assert.equal(box.props.class, 'row-actions');
  });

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

  it('KeyValues is a dl, small on request', () => {
    const list = /** @type {any} */ (
      KeyValues({ small: true, children: null })
    );
    assert.equal(list.type, 'dl');
    assert.equal(list.props.class, 'kv small');
  });
});

describe('LogBox', () => {
  it('is a named, focusable region, so it can be found and scrolled from the keyboard', () => {
    const view = /** @type {any} */ (
      LogBox({ label: 'Agent output', text: '' })
    );
    const [box] = elements(view);
    assert.equal(box.type, 'pre');
    // A bare pre is generic, which ARIA forbids to name.
    assert.equal(box.props.role, 'region');
    assert.equal(box.props['aria-label'], 'Agent output');
    assert.equal(box.props.tabindex, '0');
    assert.ok([box.props.children].flat().includes('(empty)'));
  });

  it('keeps one tree in both modes, so a switch keeps the text element and its scroll', () => {
    const plain = /** @type {any} */ (
      LogBox({ label: 'Pane', text: 'x', tall: true })
    );
    const terminal = /** @type {any} */ (
      LogBox({ label: 'Pane', text: 'x', terminal: true, tall: true })
    );
    assert.equal(plain.type, 'div');
    assert.equal(terminal.type, 'div');
    assert.equal(plain.props.class, undefined);
    assert.equal(terminal.props.class, 'terminal-fit');
    const [plainBox] = elements(plain);
    const [terminalBox] = elements(terminal);
    assert.equal(plainBox.type, terminalBox.type);
    assert.equal(plainBox.props.class, 'log tall');
    assert.equal(terminalBox.props.class, 'log tall terminal');
  });
});

describe('CopyValue', () => {
  it('opens a link apart from the dashboard, without its address', () => {
    const value = /** @type {any} */ (
      CopyValue({ value: 'https://example.com/device', link: true })
    );
    const [link, button] = elements(value);
    assert.equal(link.type, 'a');
    assert.equal(link.props.target, '_blank');
    assert.equal(link.props.rel, 'noopener noreferrer');
    assert.equal(button.props.text, 'https://example.com/device');
  });
});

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

  it('Pager renders nothing for a single page', () => {
    const props = {
      label: 'Pages',
      range: '1–3 of 3',
      onPrevious: () => {},
      onNext: () => {},
    };
    assert.equal(Pager({ ...props, hasPrevious: false, hasNext: false }), null);
    const pager = /** @type {any} */ (
      Pager({ ...props, hasPrevious: false, hasNext: true })
    );
    assert.equal(pager.type, 'nav');
    assert.deepEqual(
      elements(pager)
        .filter(child => child.type === 'button')
        .map(button => button.props.disabled),
      [true, false]
    );
  });
});
