import { render } from 'preact';
import { act } from 'preact/test-utils';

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
