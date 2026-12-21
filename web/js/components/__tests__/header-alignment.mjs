import { expect } from 'storybook/test';

/**
 * Check the spacing and vertical centers Chromium computes for header content.
 * @param {Element} text - The adjacent title or link label
 * @param {Element} badge - The badge or status control
 */
export const expectHeaderAlignment = async (text, badge) => {
  const label = text.getBoundingClientRect();
  const pill = badge.getBoundingClientRect();
  const rem = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize
  );
  const gap = Math.max(pill.left - label.right, label.left - pill.right);
  const centerDifference = Math.abs(
    label.top + label.height / 2 - (pill.top + pill.height / 2)
  );
  const pair = `${text.textContent?.trim()} / ${badge.textContent?.trim()}`;
  await expect(centerDifference, pair).toBeLessThanOrEqual(1);
  await expect(gap, pair).toBeGreaterThanOrEqual(0.3 * rem);
  await expect(getComputedStyle(badge).marginInlineEnd, pair).toBe('0px');
};
