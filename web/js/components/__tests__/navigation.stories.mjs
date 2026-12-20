import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { Navigation } from '../layout.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** Counts the sidebar badges read: 8 active jobs, 3 requests, 3 approvals. */
const BUSY = {
  jobs: { queued: 5, running: 3, leased: 0 },
  requests: { open: 7, waitingForHuman: 3 },
  approvals: { pending: 3 },
};

/**
 * Opens a page for a story, with the given counts, and puts both back after
 * it.
 *
 * @param {string} path - The page the sidebar marks as current
 * @param {object | null} [counts] - What GET /status says, or nothing yet
 * @returns {() => void} Puts the page and the counts back
 */
const open = (path, counts = null) => {
  const before = { page: location.value, counts: status.value };
  location.value = { path, query: new URLSearchParams() };
  status.value = /** @type {any} */ (counts);

  return () => {
    location.value = before.page;
    status.value = before.counts;
  };
};

/**
 * The link the sidebar marks as the current page.
 *
 * @param {HTMLElement} canvas - The story's root
 * @returns {HTMLElement} The link
 */
const currentLink = canvas =>
  /** @type {HTMLElement} */ (canvas.querySelector('[aria-current="page"]'));

/** @type {Meta<typeof Navigation>} */
export default {
  title: 'Navigation/Sidebar',
  component: Navigation,
  render: () =>
    html`<div
      style="width: 15rem; padding: 1rem 0.75rem; background: var(--surface); border: 1px solid var(--border)"
    >
      <${Navigation} />
    </div>`,
};

/**
 * The current page reads like a selected tab: accent text and a bar at its
 * edge, no fill.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const CurrentPage = {
  beforeEach: () => open('/'),
  play: async ({ canvasElement }) => {
    const link = currentLink(canvasElement);
    await expect(link).toHaveTextContent('Overview');
    const style = getComputedStyle(link);
    await expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    await expect(style.boxShadow).toMatch(/inset/);
  },
};

/**
 * A page below an entry marks that entry (a job is in the queue), and the
 * entries with work waiting show their counts.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const WithCounts = {
  beforeEach: () => open('/jobs/j_01demo', BUSY),
  play: async ({ canvasElement }) => {
    await expect(currentLink(canvasElement)).toHaveTextContent('Queue');
    await expect(canvasElement.querySelectorAll('.count')).toHaveLength(3);
    const requests = within(canvasElement).getByRole('link', {
      name: /Requests/,
    });
    await expect(requests.querySelector('.count')).toHaveTextContent('3');
  },
};

/**
 * The keyboard on the current page: the focus ring shows around the bar.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const FocusedCurrentPage = {
  beforeEach: () => open('/settings/janitor'),
  play: async ({ canvasElement }) => {
    const link = currentLink(canvasElement);
    for (let step = 0; step < 20 && document.activeElement !== link; step++) {
      await userEvent.tab();
    }
    await expect(link).toHaveTextContent('Settings');
    await expect(link.matches(':focus-visible')).toBe(true);
    await expect(getComputedStyle(link).outlineStyle).toBe('solid');
  },
};

/**
 * Runners are a section of Integrations: a runner pool marks Integrations,
 * and the sidebar has no Runners entry of its own.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const RunnersUnderIntegrations = {
  beforeEach: () => open('/integrations/runners'),
  play: async ({ canvasElement }) => {
    await expect(currentLink(canvasElement)).toHaveTextContent('Integrations');
    const labels = [...canvasElement.querySelectorAll('a')].map(link =>
      link.textContent?.trim()
    );
    await expect(labels).not.toContain('Runners');
  },
};
