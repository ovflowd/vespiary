import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CopyValue } from '../buttons.mjs';
import { ChangeList, changeCounts, writeLines } from '../change-list.mjs';
import { deadlineText, deadlineTone } from '../deadline.mjs';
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

  it('shows a link a browser could run as plain text', () => {
    const value = /** @type {any} */ (
      CopyValue({ value: 'javascript:alert(1)', link: true })
    );
    const [text, button] = elements(value);
    assert.equal(text.type, 'code');
    assert.equal(button.props.text, 'javascript:alert(1)');
  });

  it('hands its accessible name to the button', () => {
    const value = /** @type {any} */ (
      CopyValue({ value: 'vespiary status', name: 'Copy fix for status' })
    );
    const [, button] = elements(value);
    assert.equal(button.props.label, 'Copy');
    assert.equal(button.props.name, 'Copy fix for status');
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

describe('Deadline', () => {
  it('turns amber within the hour and red within 15 minutes', () => {
    const now = 1_000_000_000;
    const minute = 60_000;
    assert.equal(deadlineTone(now + 3 * 60 * minute, now), 'neutral');
    assert.equal(deadlineTone(now + 40 * minute, now), 'warn');
    assert.equal(deadlineTone(now + 9 * minute, now), 'danger');
    assert.equal(deadlineTone(now - minute, now), 'neutral');
  });

  it('counts in hours up to two days, never "tomorrow" for later today', () => {
    const hour = 60 * 60_000;
    assert.equal(deadlineText(Date.now() + 20 * hour + 60_000), 'in 20 hours');
    assert.equal(deadlineText(Date.now() + 47 * hour), 'in 47 hours');
    assert.equal(
      deadlineText(Date.now() + 9 * 60_000 + 10_000),
      'in 9 minutes'
    );
    assert.equal(deadlineText(Date.now() + 3 * hour + 60_000), 'in 3 hours');
    assert.equal(deadlineText(Date.now() + 72 * hour + 60_000), 'in 3 days');
  });
});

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

  it('counts what it adds, deletes and leaves out', () => {
    assert.equal(
      changeCounts(lines),
      '11 to add or change, 1 to delete, 1 not written'
    );
    assert.equal(
      changeCounts(lines.slice(0, 2)),
      '1 to add or change, 1 to delete'
    );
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

  it('shows a short list as a plain named list', () => {
    const list = /** @type {any} */ (
      ChangeList({ lines: lines.slice(0, 2), label: 'Files' })
    );
    assert.equal(list.type, 'ul');
    assert.equal(list.props['aria-label'], 'Files: 2 files');
    assert.equal(list.props.role, undefined);
  });
});
