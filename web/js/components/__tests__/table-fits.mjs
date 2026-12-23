import { expect } from 'storybook/test';

/**
 * Nothing in a table lies behind a scroll to the side, and no word outside of
 * a path, an id or a command is broken in two.
 *
 * @param {HTMLElement} canvas - The story
 * @returns {Promise<void>}
 */
export const expectTableFits = async canvas => {
  const wrap = /** @type {HTMLElement} */ (canvas.querySelector('.table-wrap'));
  await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
  const text = document.createTreeWalker(wrap, NodeFilter.SHOW_TEXT);
  const broken = [];
  while (text.nextNode()) {
    const node = /** @type {Text} */ (text.currentNode);
    if (node.parentElement?.closest('code, .sr-only, thead, [popover]')) {
      continue;
    }
    for (const word of node.data.matchAll(/[\p{L}\p{N}]+/gu)) {
      const range = document.createRange();
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const lines = new Set(
        [...range.getClientRects()].map(({ top }) => Math.round(top))
      );
      if (lines.size > 1) {
        broken.push(word[0]);
      }
    }
  }
  await expect(broken).toEqual([]);
};
