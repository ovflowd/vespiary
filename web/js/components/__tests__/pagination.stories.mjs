import { useState } from 'preact/hooks';
import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { Pagination } from '../pagination.mjs';

export default {
  title: 'Lists/Pagination',
  component: Pagination,
};

/** @param {{initial:number,total:number,loading:boolean}} props - Starting page and result set */
const Demo = ({ initial, total, loading }) => {
  const [page, setPage] = useState(initial);
  const [size, setSize] = useState(50);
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
export const MiddlePage = example(6, 546);
export const LastPage = example(7);
export const Loading = example(2, 340, true);
export const Empty = example(1, 0);
/** @type {import('@storybook/preact-vite').StoryObj<typeof Demo>} */
export const SmallScreen = {
  ...example(4),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const nav = canvas.getByRole('navigation', { name: 'Pagination' });
    const last = canvas.queryByRole('button', { name: 'Last' });
    if (!last) {
      await expect(canvas.getByText('Page 4 of 7')).toBeVisible();
      canvas.getByRole('button', { name: 'Previous' }).click();
      await canvas.findByText('Page 3 of 7');
      canvas.getByRole('button', { name: 'Next' }).click();
      await canvas.findByText('Showing 151–200 of 340');
      return;
    }
    await expect(
      within(nav).getByRole('button', { name: 'Page 4' })
    ).toHaveAttribute('aria-current', 'page');
    last.click();
    await canvas.findByText('Showing 301–340 of 340');
    await expect(canvas.getByRole('button', { name: 'Next' })).toBeDisabled();
    const select = /** @type {HTMLSelectElement} */ (
      canvas.getByRole('combobox', { name: 'Rows' })
    );
    select.value = '25';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await canvas.findByText('Showing 1–25 of 340');
    canvas.getByRole('button', { name: 'Page 3' }).click();
    await canvas.findByText('Showing 51–75 of 340');
  },
};
