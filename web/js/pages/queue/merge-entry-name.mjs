/**
 * Uses the queue entry's title when it has one.
 * @param {{title?: string, id: string}} entry - Work in the merge queue
 * @returns {string} The title to display, falling back to the entry ID
 */
export const mergeEntryName = entry => entry.title || entry.id;
