/**
 * A slow refresh must not take the cursor from a field the person moved to
 * meanwhile. Focus that stayed in the changed row has not moved.
 * @param {Element|null} [row] - Row or card being changed
 * @returns {()=>boolean} Whether another control has focus now
 */
export const focusMoved = row => {
  const start = document.activeElement;
  return () => {
    const now = document.activeElement;
    return Boolean(
      now && now !== document.body && now !== start && !row?.contains(now)
    );
  };
};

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
  const moved = focusMoved(list[index]);
  return () => {
    if (index < 0 || moved()) {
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
