/** Distance from the top after which a reader may be looking at older rows. */
export const LIVE_LIST_TOP_PX = 120;

/** Returns to the newest rows in a live list.
 * @returns {void} No value
 */
export const scrollToNewest = () => window.scrollTo({ top: 0 });
