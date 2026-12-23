import { expect, userEvent, waitFor } from 'storybook/test';

/**
 * Unfolds the filters above a list, which a phone keeps behind one button.
 *
 * @param {HTMLElement} root - The story's root
 * @returns {Promise<void>} Settles once every filter shows
 */
export const openFilters = async root => {
  await waitFor(() => expect(root.querySelector('.filters')).not.toBeNull());
  for (const toggle of root.querySelectorAll('.filters-toggle')) {
    if (
      toggle.checkVisibility() &&
      toggle.getAttribute('aria-expanded') === 'false'
    ) {
      await userEvent.click(toggle);
    }
  }
};
