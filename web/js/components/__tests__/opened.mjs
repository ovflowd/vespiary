import { expect, waitFor } from 'storybook/test';

/**
 * Waits for the modal to open: it opens in an effect after the render, and
 * axe would otherwise check a closed, hidden dialog.
 *
 * @param {{ canvasElement: HTMLElement }} context - The story's root
 * @returns {Promise<void>} Settles once the dialog is open
 */
export const opened = async ({ canvasElement }) => {
  await waitFor(() =>
    expect(canvasElement.querySelector('dialog')?.open).toBe(true)
  );
};
