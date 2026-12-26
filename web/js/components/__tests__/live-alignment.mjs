import { expect } from 'storybook/test';

import { connection } from '../../lib/live.mjs';

/**
 * Show an open event stream for the life of a story.
 * @returns {() => void} Callback that runs the deferred operation.
 */
export const openStream = () => {
  const previous = connection.value;
  connection.value = 'open';
  return () => {
    connection.value = previous;
  };
};

/**
 * @param {Element} element - Visible title, control or dot
 * @returns {number} Vertical centre in viewport coordinates
 */
const centre = element => {
  const box = element.getBoundingClientRect();
  return box.top + box.height / 2;
};

/**
 * Check the badge and its dot independently of the surrounding control height.
 * @param {HTMLElement} root - Story canvas
 * @param {Element} beside - Heading or pause button
 */
export const expectLiveAlignment = async (root, beside) => {
  const badge = root.querySelector('.live-badge');
  const dot = badge?.querySelector('.live-dot');
  if (!badge || !dot) {
    throw new Error('Missing live badge or dot');
  }
  await expect(badge).toHaveTextContent('Live');
  await expect(Math.abs(centre(badge) - centre(beside))).toBeLessThan(1);
  await expect(Math.abs(centre(dot) - centre(badge))).toBeLessThan(1);
};
