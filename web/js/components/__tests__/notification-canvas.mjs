import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, userEvent, waitFor } from 'storybook/test';

/**
 * Portable stories remove the canvas without unmounting its Preact tree.
 * Dispose the feed before another story opens the shared inbox, otherwise
 * detached feeds can still publish their counts to the next story's bell.
 * @param {{canvasElement: HTMLElement}} context - Story canvas
 * @returns {() => Promise<void>} Cleanup that also flushes passive subscription disposals
 */
export const notificationCanvas =
  ({ canvasElement }) =>
  () =>
    act(() => render(null, canvasElement));

/**
 * Bring the trigger into view before opening the menu. The overlay closes
 * immediately when its trigger is outside the viewport.
 * @param {HTMLElement} trigger - Notification row's More options button
 */
export async function openNotificationMenu(trigger) {
  const sheet = trigger.closest('.chat-sheet, .chat-slot');
  if (sheet) {
    await waitFor(() => expect(sheet.getAnimations()).toHaveLength(0));
  }
  trigger.scrollIntoView({
    block: 'center',
    inline: 'nearest',
    behavior: 'instant',
  });
  await userEvent.click(trigger);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
}
