import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Pagination } from '../pagination.mjs';

export default {
  title: 'Lists/Pagination',
  component: Pagination,
};

/** @param {{initial:number,total:number,loading:boolean,initialSize?:number}} props - Starting page and result set */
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
 */
const example = (page, total = 340, loading = false) => ({
  render: () =>
    html`<${Demo} initial=${page} total=${total} loading=${loading} />`,
});
export const FirstPage = example(1);
export const MiddlePage = example(5, 1000);
export const LastPage = example(7);
export const Loading = example(2, 340, true);

export const Thousands = example(2356, 500000);
export const LongCounts = example(12345678, 1000000000);
/** @param {number} total - Results fitting on one page */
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
/** @type {import('@storybook/preact-vite').StoryObj<typeof Demo>} */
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
 * @returns {import('@storybook/preact-vite').StoryObj<typeof Demo>} Resize and restore the page size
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
