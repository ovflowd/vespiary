/** What can be hidden on its own inside a list or a quote that is cut. */
const BLOCKS =
  'p, ul, ol, li, blockquote, pre, table, hr, h3, h4, h5, h6, details, .md-alert';

/** What a cut can go through between two blocks. */
const CONTAINERS = 'ul, ol, li, blockquote, .md-alert';

/**
 * @param {Element[]} blocks - Siblings in reading order
 * @param {number} bottom - Where the box ends
 * @returns {Element[]} Those that start below it, also inside the one it cuts
 */
const startingBelow = (blocks, bottom) =>
  blocks.flatMap(block => {
    const box = block.getBoundingClientRect();
    if (box.top >= bottom) {
      return [block];
    }
    return box.bottom > bottom && block.matches(CONTAINERS)
      ? startingBelow(
          [...block.children].filter(child => child.matches(BLOCKS)),
          bottom
        )
      : [];
  });

/**
 * Show every block again.
 * @param {HTMLElement} box - The clamped box
 */
export const uncut = box => {
  for (const block of box.querySelectorAll('[hidden="until-found"]')) {
    block.removeAttribute('hidden');
  }
};

/**
 * Hide what starts below the end of a clamped box, so that Tab passes over it
 * and find in page can open the box. Browsers do not scroll clipped text into
 * view for a match.
 * @param {HTMLElement} box - The clamped box, whose child holds the blocks
 * @returns {boolean} Whether anything is cut off
 */
export const cutBelow = box => {
  uncut(box);
  if (box.scrollHeight <= box.clientHeight + 1) {
    return false;
  }
  const { bottom } = box.getBoundingClientRect();
  const blocks = [...(box.firstElementChild?.children ?? [])];
  for (const block of startingBelow(blocks, bottom)) {
    block.setAttribute('hidden', 'until-found');
  }
  return true;
};
