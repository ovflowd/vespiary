/** Returns keyboard focus to the heading of the current page. */
export const focusPageTitle = () => {
  document.getElementById('page-title')?.focus();
};

/**
 * Reveals an element once the browser has a chance to lay out the page.
 * @param {() => Element | null} find - Finds the target when the frame runs
 * @param {ScrollIntoViewOptions} [options] - Scroll alignment
 */
export const revealNextFrame = (find, options) => {
  requestAnimationFrame(() => find()?.scrollIntoView(options));
};
