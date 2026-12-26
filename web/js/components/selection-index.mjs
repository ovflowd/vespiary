/**
 * Steps through a nonempty list and wraps at either end. Callers choose
 * their own initial index, including how to move before a choice is active.
 * @param {number} index - Current selection
 * @param {1 | -1} step - Direction
 * @param {number} count - Number of choices
 * @returns {number} The next selection
 */
export const wrapIndex = (index, step, count) => (index + step + count) % count;
