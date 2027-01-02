import { expect } from 'storybook/test';

/**
 * Check that an icon action is visible and uses the icon button style.
 * @param {HTMLElement} button - The action found by its accessible name
 */
export async function expectVisibleIconButton(button) {
  await expect(button).toBeVisible();
  await expect(button).toHaveClass('icon');
}
