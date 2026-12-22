import { expect } from 'storybook/test';

/** @param {Element} box - Painted box
 * @param {'top'|'bottom'} edge - Which corners to probe
 * @param {number} inset - Distance from both sides of the corner
 * @returns {boolean[]} Whether the box paints its left and right corner */
const corners = (box, edge, inset) => {
  const { left, right, top, bottom } = box.getBoundingClientRect();
  const y = edge === 'top' ? top + inset : bottom - inset;
  return [left + inset, right - inset].map(x =>
    box.contains(document.elementFromPoint(x, y))
  );
};

/** @param {HTMLElement} root - Story canvas
 * @returns {HTMLElement} The pager */
const barOf = root => {
  const bar = root.querySelector('.pagination');
  if (!(bar instanceof HTMLElement)) {
    throw new Error('Missing pager');
  }
  return bar;
};

/** The bar reads as the last part of its card: no gap, one outline, and only
 * the outer corners round.
 * @param {HTMLElement} root - Story canvas with one paged list in a card */
export const expectAttached = async root => {
  const bar = barOf(root);
  const card = bar.closest('.card');
  const list = bar.previousElementSibling;
  if (!card || !list) {
    throw new Error('Missing list');
  }
  // Until the end of the card is in view the bar sticks to the window.
  card.scrollIntoView({ block: 'end' });
  const outline = getComputedStyle(card);
  const line = Number.parseFloat(outline.borderBottomWidth);
  const outer = card.getBoundingClientRect();
  const rect = bar.getBoundingClientRect();
  await expect(rect.top, 'gap').toBeCloseTo(
    list.getBoundingClientRect().bottom,
    1
  );
  await expect(rect.left, 'left').toBeCloseTo(outer.left + line, 1);
  await expect(rect.right, 'right').toBeCloseTo(outer.right - line, 1);
  await expect(rect.bottom, 'bottom').toBeCloseTo(outer.bottom - line, 1);
  const style = getComputedStyle(bar);
  await expect(style.backgroundColor).toBe(outline.backgroundColor);
  await expect(style.borderTopColor).toBe(outline.borderBottomColor);
  await expect(
    [
      style.borderTopWidth,
      style.borderRightWidth,
      style.borderBottomWidth,
      style.borderLeftWidth,
    ].join(' ')
  ).toBe('1px 0px 0px 0px');
  // An arc of radius r leaves the diagonal at r * (1 - 1 / √2) from the corner.
  const arc =
    (Number.parseFloat(outline.borderBottomLeftRadius) - line) * 0.293;
  await expect(corners(bar, 'bottom', arc - 0.9)).toEqual([false, false]);
  await expect(corners(bar, 'bottom', arc + 0.9)).toEqual([true, true]);
  await expect(corners(bar, 'top', 1.5)).toEqual([true, true]);
  await expect(corners(list, 'bottom', 1)).toEqual([true, true]);
};

/** Beside separate cards the bar is a rounded box of its own.
 * @param {HTMLElement} root - Story canvas with one paged list of cards */
export const expectSeparate = async root => {
  const bar = barOf(root);
  const style = getComputedStyle(bar);
  const card = root.querySelector('.card');
  if (!card || bar.closest('.card')) {
    throw new Error('Expected a pager beside cards');
  }
  await expect(style.border).toBe(getComputedStyle(card).border);
  await expect(style.borderRadius).toBe(getComputedStyle(card).borderRadius);
  bar.scrollIntoView({ block: 'end' });
  const list = bar.previousElementSibling?.getBoundingClientRect();
  await expect(bar.getBoundingClientRect().top).toBeGreaterThan(
    (list?.bottom ?? Infinity) + 4
  );
};

/** @param {HTMLElement} control - Control to focus
 * @param {Element} box - Closest box that clips it */
export const expectWholeRing = async (control, box) => {
  control.focus();
  const style = getComputedStyle(control);
  const ring =
    Math.max(0, Number.parseFloat(style.outlineWidth)) +
    Math.max(0, Number.parseFloat(style.outlineOffset));
  const rect = control.getBoundingClientRect();
  const clip = box.getBoundingClientRect();
  const name = control.getAttribute('aria-label') ?? control.textContent ?? '';
  await expect(rect.left - ring, name).toBeGreaterThanOrEqual(clip.left);
  await expect(rect.right + ring, name).toBeLessThanOrEqual(clip.right);
  await expect(rect.top - ring, name).toBeGreaterThanOrEqual(clip.top);
  await expect(rect.bottom + ring, name).toBeLessThanOrEqual(clip.bottom);
};
