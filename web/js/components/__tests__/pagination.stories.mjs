import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Pagination } from '../pagination/pagination.mjs';
import { Card } from '../ui/card.mjs';
import { DataTable } from '../ui/data-table.mjs';
import {
  expectAttached,
  expectSeparate,
  expectWholeRing,
} from './attached-pager.mjs';
import layout from './story-layout.module.css';

/** @import { VNode } from 'preact' */
/** @import { StoryObj } from '@storybook/preact-vite' */

export default {
  title: 'Lists/Pagination',
  component: Pagination,
};

/**
 * @param {{initial:number,total:number,loading:boolean,initialSize?:number}} props - Starting page and result set
 * @returns {VNode} Markup for the pagination.
 */
const Demo = ({ initial, total, loading, initialSize = 50 }) => {
  const [page, setPage] = useState(initial);
  const [size, setSize] = useState(initialSize);
  return html`<${Pagination}
    page=${page}
    size=${size}
    total=${total}
    loading=${loading}
    change=${(/** @type {number} */ next, /** @type {number} */ limit) => {
      setPage(next);
      setSize(limit);
    }}
  />`;
};

/**
 * @param {number} page - Page number
 * @param {number} [total] - Matching rows
 * @param {boolean} [loading] - Awaiting data
 * @returns {{ render: () => any }} A story renderer with the requested page size, total, and loading state.
 */
const example = (page, total = 340, loading = false) => ({
  render: () =>
    html`<${Demo} initial=${page} total=${total} loading=${loading} />`,
});
export const FirstPage = example(1);
/** @type {StoryObj<typeof Demo>} */
export const MiddlePage = {
  ...example(5, 1000),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const before = canvas.queryByRole('button', { name: 'Page 4' });
    const current = canvas.queryByRole('button', { name: 'Page 5' });
    // A phone shows only the arrows.
    if (before && current) {
      await expect(current.getBoundingClientRect().left).toBeLessThan(
        before.getBoundingClientRect().right
      );
      await expect(getComputedStyle(current).borderRadius).toBe('0px');
    }
  },
};
export const LastPage = example(7);
export const Loading = example(2, 340, true);

export const Thousands = example(2356, 500000);
export const LongCounts = example(12345678, 1000000000);
/**
 * @param {number} total - Results fitting on one page
 * @returns {{ play: ({ canvasElement }: { canvasElement: HTMLElement }) => Promise<void>; render: () => any }} The story renderer and its browser interaction.
 */
const hidden = total => ({
  ...example(1, total),
  /** @param {{ canvasElement: HTMLElement }} context - Story canvas */
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole('navigation')).toBeNull();
  },
});
export const SinglePage = hidden(50);
export const OneItem = hidden(1);
export const Empty = hidden(0);
/** @type {StoryObj<typeof Demo>} */
export const SmallScreen = {
  ...example(4),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const next = canvas.getByRole('button', { name: 'Next' });
    const previous = canvas.getByRole('button', { name: 'Previous' });
    const first = canvas.queryByRole('button', { name: 'Page 1' }) ?? previous;
    const last = canvas.queryByRole('button', { name: 'Page 7' }) ?? next;
    previous.focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect(first === previous ? next : first).toHaveFocus();
    await userEvent.keyboard('{End}');
    await expect(last).toHaveFocus();
    await userEvent.keyboard('{Home}');
    await expect(first).toHaveFocus();
    await userEvent.keyboard('{End}{ArrowLeft}');
    await expect(
      canvas.queryByRole('button', { name: 'Page 6' }) ?? previous
    ).toHaveFocus();
    next.click();
    await canvas.findByText('201–250 of 340');
    await userEvent.selectOptions(canvas.getByRole('combobox'), '10');
    await canvas.findByText('1–10 of 340');
    await expect(
      canvas.getByRole('button', { name: 'Previous' })
    ).toBeDisabled();
  },
};

/**
 * @param {number} total - Matching rows
 * @param {number} initialSize - Starting page size
 * @param {number} larger - Size that fits every row
 * @returns {StoryObj<typeof Demo>} Resize and restore the page size
 */
const resize = (total, initialSize, larger) => ({
  render: () =>
    html`<${Demo}
      initial=${1}
      total=${total}
      initialSize=${initialSize}
      loading=${false}
    />`,
  play: async ({ canvas }) => {
    const rows = () => canvas.getByRole('combobox', { name: 'Rows per page' });
    await userEvent.selectOptions(rows(), String(larger));
    await canvas.findByText(`1–${total} of ${total}`);
    await expect(canvas.queryByRole('button', { name: 'Next' })).toBeNull();
    await userEvent.selectOptions(rows(), String(initialSize));
    await canvas.findByText(`1–${initialSize} of ${total}`);
    await expect(canvas.getByRole('button', { name: 'Next' })).toBeEnabled();
  },
});
export const ResizeSinglePage = resize(70, 50, 100);
export const ResizeFromTen = resize(20, 10, 25);
export const ResizeFromTwentyFive = resize(40, 25, 50);

/** @param {number} count - Rows
 * @param {boolean} [wide] - Wider than any window
 * @returns {VNode[]} Example table rows with optional non-wrapping notes.
 */
const rows = (count, wide = false) =>
  Array.from(
    { length: count },
    (_, i) =>
      html`<tr>
        <td data-label="Name"><a href="#/record">Record ${i + 1}</a></td>
        <td data-label="Note" class=${wide ? 'nowrap' : undefined}>
          ${wide ? 'A note that never wraps. '.repeat(12) : 'A note'}
        </td>
      </tr>`
  );

/**
 * @param {{total:number,count?:number,wrapper?:string,card?:boolean,wide?:boolean,busy?:boolean}} props - Paged table
 * @returns {VNode} Markup for the data table, or no content when hidden.
 */
const PagedTable = ({ total, count = 5, wrapper, card, wide, busy }) =>
  html`<${DataTable}
    caption="Records"
    columns=${['Name', 'Note']}
    card=${card}
    class=${wrapper}
    busy=${busy}
    footer=${busy ? null : html`<${Demo} initial=${1} total=${total} loading=${false} />`}
    >${rows(count, wide)}<//
  >`;

/** @param {() => any} render - Paged list
 * @param {(root:HTMLElement) => Promise<void>} [check] - What the bar must look like
 * @returns {StoryObj} */
const placed = (render, check = expectAttached) => ({
  render,
  play: async ({ canvasElement }) => {
    await check(canvasElement);
    const bar = canvasElement.querySelector('.pagination');
    const list = bar?.previousElementSibling;
    const last = [...(list?.querySelectorAll('a') ?? [])].at(-1);
    if (!bar || !list || !last) {
      throw new Error('Missing paged list');
    }
    // A keyboard event makes the browser draw the ring on focus.
    await userEvent.tab();
    await expectWholeRing(last, list);
    for (const control of within(canvasElement)
      .getByRole('navigation')
      .querySelectorAll('button:not(:disabled), select')) {
      if (control instanceof HTMLElement && control.offsetWidth) {
        await expectWholeRing(control, bar);
      }
    }
  },
});
export const UnderTable = placed(
  () => html`<${PagedTable} card total=${340} />`
);
export const InsideCard = placed(
  () =>
    html`<${Card} flush label="Queue"
      ><p class="merge-toolbar">Controls of the card</p>
      <${PagedTable} total=${340}
    /><//>`
);
export const UnderStackedRows = placed(
  () =>
    html`<div class=${layout.paginationFrame}>
      <${PagedTable}
        wrapper="card flush table-wrap security-table"
        total=${340}
      />
    </div>`
);
export const UnderScrollingList = placed(
  () =>
    html`<${Card} flush label="Requests"
      ><div class=${`request-list ${layout.paginationList}`}>
        ${Array.from({ length: 12 }, (_, i) => html`<p class="request-row"><a href="#/record">Request ${i + 1}</a></p>`)}
      </div>
      <${Demo} initial=${1} total=${340} loading=${false}
    /><//>`
);
export const UnderWideTable = {
  render: () => html`<${PagedTable} card wide total=${340} />`,
  /** @param {{ canvasElement: HTMLElement }} context - Story canvas */
  play: async ({ canvasElement }) => {
    const box = canvasElement.querySelector('.page-scroll');
    await expect(box?.scrollWidth).toBeGreaterThan(box?.clientWidth ?? 0);
    await expectAttached(canvasElement);
    box?.scrollTo({ left: 400 });
    await expectAttached(canvasElement);
  },
};
export const BesideCards = placed(
  () =>
    html`<div class="stack">
      <div class="stack">
        ${['First', 'Second'].map(name => html`<${Card} title=${name}><a href="#/record">Open ${name}</a><//>`)}
      </div>
      <${Demo} initial=${1} total=${340} loading=${false} />
    </div>`,
  expectSeparate
);

/** The table closes its card when no bar follows.
 * @param {() => any} render - Table without a bar
 * @returns {{ render: () => any; play: ({ canvasElement }: { canvasElement: HTMLElement }) => Promise<void> }} The render, htmlelement and canvas element.
 */
const unpaged = render => ({
  render,
  /** @param {{ canvasElement: HTMLElement }} context - Story canvas */
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('.pagination')).toBeNull();
    const card = canvasElement.querySelector('.card');
    const wrap = canvasElement.querySelector('.table-wrap');
    if (!card || !wrap) {
      throw new Error('Missing table');
    }
    const outer = card.getBoundingClientRect();
    const inner = wrap.getBoundingClientRect();
    await expect(outer.bottom - inner.bottom).toBeLessThanOrEqual(1);
    for (const x of [inner.left + 1.5, inner.right - 1.5]) {
      await expect(
        wrap.contains(document.elementFromPoint(x, inner.bottom - 1.5))
      ).toBe(false);
    }
  },
});
export const SinglePageUnderTable = unpaged(
  () => html`<${PagedTable} card total=${5} />`
);
export const SinglePageInsideCard = unpaged(
  () =>
    html`<${Card} flush label="Queue"
      ><p class="merge-toolbar">Controls of the card</p>
      <${PagedTable} total=${5}
    /><//>`
);
export const LoadingInsideCard = unpaged(
  () =>
    html`<${Card} flush label="Queue"
      ><p class="merge-toolbar">Controls of the card</p>
      <${PagedTable} busy total=${340}
    /><//>`
);

/** @type {StoryObj} */
export const LongTable = {
  render: () => html`<${PagedTable} card total=${340} count=${50} />`,
  play: async ({ canvas, canvasElement }) => {
    window.scrollTo(0, 0);
    const bar = canvas.getByRole('navigation');
    const edge = document.documentElement.clientHeight;
    await expect(bar.getBoundingClientRect().bottom).toBeCloseTo(edge, 0);
    // The bar covers the rows behind it up to its corners.
    for (const x of [1, bar.clientWidth - 1]) {
      const { left, bottom } = bar.getBoundingClientRect();
      await expect(
        bar.contains(document.elementFromPoint(left + x, bottom - 1))
      ).toBe(true);
    }
    canvas.getByRole('link', { name: 'Record 40' }).focus();
    await expect(
      canvas.getByRole('link', { name: 'Record 40' }).getBoundingClientRect()
        .bottom
    ).toBeLessThan(bar.getBoundingClientRect().top);
    await expectAttached(canvasElement);
  },
};
