import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { Pager } from '../list-controls.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PAGE = 50;
const TOTAL = 340;

/**
 * A pager over 340 items, 50 a page.
 *
 * @param {{ start: number }} props - Items before the first page shown
 * @returns {any} The pager
 */
const Paging = ({ start }) => {
  const [offset, setOffset] = useState(start);
  const end = Math.min(offset + PAGE, TOTAL);

  return html`<${Pager}
    label="History pages"
    range=${`${offset + 1}–${end} of ${TOTAL}`}
    hasPrevious=${offset > 0}
    hasNext=${end < TOTAL}
    onPrevious=${() => setOffset(Math.max(offset - PAGE, 0))}
    onNext=${() => setOffset(offset + PAGE)}
    previousLabel="Newer"
    nextLabel="Older"
  />`;
};

/** @type {Meta<typeof Pager>} */
export default {
  title: 'Navigation/Pager',
  component: Pager,
};

/** @type {StoryObj<typeof Pager>} */
export const FirstPage = { render: () => html`<${Paging} start=${0} />` };

/** @type {StoryObj<typeof Pager>} */
export const MiddlePage = { render: () => html`<${Paging} start=${150} />` };

/** @type {StoryObj<typeof Pager>} */
export const LastPage = { render: () => html`<${Paging} start=${300} />` };

/** @type {StoryObj<typeof Pager>} */
export const OnePage = {
  render: () =>
    html`<${Pager}
        label="History pages"
        range="1–12 of 12"
        hasPrevious=${false}
        hasNext=${false}
        onPrevious=${() => {}}
        onNext=${() => {}}
      />
      <p class="muted small">Nothing above: everything fits on one page.</p>`,
};
