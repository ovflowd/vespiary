import { afterEach, expect, inject, vi } from 'vitest';
import { page } from 'vitest/browser';

const MAX_HEIGHT = 4000;
const QUIET_MS = 100;
const SETTLE_MS = 3000;

// Both trees render the same moment. Timers keep running.
vi.setSystemTime(inject(/** @type {never} */ ('now')));

/**
 * Waits for the markup to stay as it is: many stories still load data when
 * their play function ends, and the height of the page depends on it.
 */
const settled = async () => {
  const { promise, resolve } = Promise.withResolvers();
  let quiet = setTimeout(resolve, QUIET_MS);
  const limit = setTimeout(resolve, SETTLE_MS);
  const observer = new MutationObserver(() => {
    clearTimeout(quiet);
    quiet = setTimeout(resolve, QUIET_MS);
  });
  observer.observe(document, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  await promise;
  observer.disconnect();
  clearTimeout(limit);
};

/**
 * Tells a picture that is new or different from one that never settled.
 *
 * @param {unknown} error - What the screenshot matcher threw
 * @returns {string | undefined} Vitest's name for the outcome
 */
const outcomeOf = error =>
  /** @type {{ __vitest_error_context__?: { meta?: { outcome?: string } } }} */ (
    error
  ).__vitest_error_context__?.meta?.outcome;

// Storybook removes a story when the next one starts, so it is still there.
afterEach(async ({ task }) => {
  const meta =
    /** @type {{ storyId?: string, visual?: { image: string, changed?: boolean } }} */ (
      task.meta
    );
  if (!meta.storyId) {
    return;
  }
  const layout = task.file.projectName?.replaceAll(/^storybook-| .*$/g, '');
  const visual = { image: `${layout}/${meta.storyId.replace('--', '/')}` };
  meta.visual = visual;
  if (task.result?.state === 'fail') {
    return;
  }
  await settled();
  const height = document.documentElement.scrollHeight;
  if (height > innerHeight) {
    await page.viewport(innerWidth, Math.min(height, MAX_HEIGHT));
  }
  try {
    await expect(page).toMatchScreenshot(visual.image);
  } catch (error) {
    const outcome = outcomeOf(error);
    if (outcome !== 'mismatch' && outcome !== 'missing-reference') {
      throw error;
    }
    meta.visual = { ...visual, changed: outcome === 'mismatch' };
  }
});
