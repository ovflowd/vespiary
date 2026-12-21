/**
 * Remember display order before a refresh removes the active row. Prefer
 * the next available action, then work backwards at the end of the list.
 * @param {string} rows - Selector for keyed rows
 * @param {string} id - Row being changed
 * @param {string} action - Controls within each row
 */
export const afterRow = (rows, id, action) => {
  const list = Array.from(document.querySelectorAll(rows));
  const index = list.findIndex(row => row.getAttribute('data-row') === id);
  const neighbors = [
    ...list.slice(index + 1),
    ...list.slice(0, index).toReversed(),
  ];
  return () => {
    if (index < 0) {
      return;
    }
    for (const row of neighbors) {
      for (const target of row.querySelectorAll(action)) {
        if (
          target instanceof HTMLElement &&
          target.getClientRects().length &&
          !target.matches(':disabled,[aria-disabled=true]') &&
          !target.closest('[inert]')
        ) {
          target.focus({ preventScroll: true });
          return;
        }
      }
    }
    document.getElementById('page-title')?.focus({ preventScroll: true });
  };
};
