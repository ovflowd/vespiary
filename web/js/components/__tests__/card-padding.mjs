import { expect } from 'storybook/test';

/**
 * Measure to the content inside scroll wrappers so their own padding counts.
 *
 * @param {Element} card - A rendered card with at least one child
 */
export const expectCardPadding = async card => {
  const style = getComputedStyle(card);
  const last = card.lastElementChild;
  const content = last?.matches('.overview-scroll, .table-wrap')
    ? last.lastElementChild
    : last;
  if (!content) {
    throw new Error('Expected a card with visible content');
  }
  const gap =
    card.getBoundingClientRect().bottom -
    Number.parseFloat(style.borderBottomWidth) -
    content.getBoundingClientRect().bottom;
  await expect(
    Math.abs(gap - Number.parseFloat(style.paddingTop))
  ).toBeLessThanOrEqual(1);
};
