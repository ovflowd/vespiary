import { expect } from 'storybook/test';

import { html } from '../../lib/html.mjs';

/** @import { VNode } from 'preact' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {() => Markup} story - Page content in the dashboard's main container
 * @returns {VNode} Markup for the main.
 */
export const main = story => html`<main class="main">${story()}</main>`;

/**
 * @param {Element} element - Element inheriting the rem-based spacing token
 * @returns {number} The inherited gap converted to pixels using the root font size.
 */
const gapPixels = element =>
  Number.parseFloat(getComputedStyle(element).getPropertyValue('--gap')) *
  Number.parseFloat(getComputedStyle(document.documentElement).fontSize);

/**
 * Check the card edges, including when a responsive grid has several columns.
 * @param {Element[]} cards - Ordered cards within the same stack or grid
 * @param {number} count - Minimum number of vertical gaps expected
 */
export const expectCardGaps = async (cards, count) => {
  const edges = cards.map(card => card.getBoundingClientRect());
  let checked = 0;
  for (const [index, card] of cards.entries()) {
    const style = getComputedStyle(card);
    await expect(style.marginBlockStart).toBe('0px');
    await expect(style.marginBlockEnd).toBe('0px');
    const { left, top } = edges[index];
    const above = edges
      .slice(0, index)
      .findLast(edge => edge.left === left && edge.top < top);
    if (above) {
      await expect(top - above.bottom).toBeCloseTo(gapPixels(card), 1);
      checked++;
    }
  }
  await expect(checked).toBeGreaterThanOrEqual(count);
};

/** Nothing in a card reaches into its padding on the right.
 * @param {Element} canvas - Story with cards */
export const expectInsideCards = async canvas => {
  for (const card of canvas.querySelectorAll('.card')) {
    const style = getComputedStyle(card);
    const edge =
      card.getBoundingClientRect().right -
      Number.parseFloat(style.paddingRight) -
      Number.parseFloat(style.borderRightWidth);
    for (const child of card.querySelectorAll('*')) {
      const { right } = child.getBoundingClientRect();
      await expect(right, child.outerHTML).toBeLessThanOrEqual(edge + 1);
    }
  }
};

/** @param {Element} card - Last card or card row on the page */
export const expectPagePadding = async card => {
  const page = /** @type {HTMLElement} */ (card.closest('main'));
  await expect(
    Number.parseFloat(getComputedStyle(page).paddingBlockEnd)
  ).toBeGreaterThanOrEqual(gapPixels(page));
  await expect(
    page.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom
  ).toBeGreaterThanOrEqual(gapPixels(page));
};

/** @param {Element} card - Padded card with a final form action row */
export const expectFooterPadding = async card => {
  const footer = /** @type {Element} */ (
    card.querySelector(
      ':scope > form > .form-lock > .actions:last-child, :scope > .stack > .actions:last-child'
    )
  );
  const style = getComputedStyle(card);
  const cardBox = card.getBoundingClientRect();
  const footerBox = footer.getBoundingClientRect();
  await expect(cardBox.bottom - footerBox.bottom).toBeCloseTo(
    Number.parseFloat(style.paddingBottom) +
      Number.parseFloat(style.borderBottomWidth),
    1
  );
  await expect(cardBox.right - footerBox.right).toBeCloseTo(
    Number.parseFloat(style.paddingRight) +
      Number.parseFloat(style.borderRightWidth),
    1
  );
};
