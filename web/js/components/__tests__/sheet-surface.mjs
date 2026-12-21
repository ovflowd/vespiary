import { expect } from 'storybook/test';

/**
 * Calculate WCAG relative luminance for a computed sRGB background.
 *
 * @param {Element} element - Surface to measure
 * @returns {number} Relative luminance
 */
const luminance = element => {
  const channels = getComputedStyle(element).backgroundColor.match(/\d+/g);
  if (!channels || channels.length !== 3) {
    throw new Error('Expected an opaque sRGB surface');
  }
  return channels.map(Number).reduce((total, channel, index) => {
    const srgb = channel / 255;
    const linear =
      srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    return total + linear * [0.2126, 0.7152, 0.0722][index];
  }, 0);
};

/**
 * Check the fill difference in addition to the card's border and shadow.
 *
 * @param {Element} card - A neutral card in the panel
 */
export const expectSheetContrast = async card => {
  const sheet = card.closest('.chat-dock, .chat-sheet');
  if (!sheet) {
    throw new Error('Expected a card inside the sheet');
  }
  const ratio = (luminance(card) + 0.05) / (luminance(sheet) + 0.05);
  await expect(ratio).toBeGreaterThanOrEqual(1.05);
};
