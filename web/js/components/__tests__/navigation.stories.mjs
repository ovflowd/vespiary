import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { MergeContext } from '../../lib/queue-resource.mjs';
import { location } from '../../lib/router.mjs';
import { status } from '../../lib/status.mjs';
import { TunnelContext } from '../../lib/tunnel.mjs';
import { Shell } from '../layout.mjs';
import { MergeCount } from '../merge-badge.mjs';
import { Navigation, navGroups } from '../navigation.mjs';
import layout from './story-layout.module.css';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** Lets the shell's page focus, which a route change defers a frame, land. */
const settleFocus = async () => {
  for (let frame = 0; frame < 3; frame++) {
    await new Promise(requestAnimationFrame);
  }
};

/** Counts the sidebar badges read: 8 active jobs, 3 requests, 2 follow-ups, 3 approvals, 2 suggested memories. */
const BUSY = {
  jobs: { queued: 5, running: 3, leased: 0 },
  requests: { open: 7, waitingForHuman: 3 },
  followups: { person: 2, agents: 40 },
  approvals: { pending: 3 },
  memories: { pending: 2 },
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
  subcomponents: { MergeCount },
  render: () =>
    html`<div class=${layout.sidebarPreview}>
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
    await expect(canvasElement.querySelectorAll('.count')).toHaveLength(5);
    for (const words of [
      'Memory, 2 suggestions',
      'Follow-ups, 2 to decide',
      'Queue, 8 jobs',
      'Requests, 3 waiting for you',
      'Approvals, 3 waiting',
    ]) {
      await expect(canvasElement).toHaveTextContent(words);
    }
    const requests = within(canvasElement).getByRole('link', {
      name: /Requests/,
    });
    await expect(requests.querySelector('.count')).toHaveTextContent('3');
    const memory = within(canvasElement).getByRole('link', { name: /Memory/ });
    await expect(memory.querySelector('.count')).toHaveTextContent('2');
    const followups = within(canvasElement).getByRole('link', {
      name: /Follow-ups/,
    });
    await expect(followups.querySelector('.count')).toHaveTextContent('2');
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

/**
 * Renders the sidebar in the dashboard shell.
 * @returns {VNode} Markup for the shell.
 */
const fullSidebar = () =>
  html`<${Shell}><h1 id="page-title" tabindex="-1">Follow-ups</h1><//>`;

/**
 * Opens the drawer at phone widths and checks the signed-in owner's navigation.
 *
 * @param {HTMLElement} canvasElement - The story's root
 * @returns {Promise<HTMLElement>} The full route navigation
 */
const checkRoutes = async canvasElement => {
  const canvas = within(canvasElement);
  const opener = canvas.queryByRole('button', { name: 'Open navigation' });
  if (opener) {
    await userEvent.click(opener);
    // A menu closes when its button is off the screen, as while this slides in.
    const drawer = canvasElement.querySelector('.sidebar');
    await waitFor(() =>
      expect(drawer?.getBoundingClientRect().left).toBeGreaterThanOrEqual(0)
    );
  }
  const nav = await canvas.findByRole('navigation', { name: 'Main' });
  const routes = navGroups().flatMap(([, items]) => items);
  const links = within(nav).getAllByRole('link');
  await expect(links).toHaveLength(routes.length);
  for (const [index, route] of routes.entries()) {
    const link = links[index];
    await expect(link).toHaveAccessibleName(
      expect.stringContaining(route.label)
    );
    const icon = link.querySelector('svg.icon');
    await expect(icon?.querySelector('path')).toBeInTheDocument();
    await expect(icon).toHaveAttribute('aria-hidden', 'true');
  }
  return nav;
};

/** @type {StoryObj<typeof Navigation>} */
export const FullSidebarExpanded = {
  render: fullSidebar,
  beforeEach: () => open('/followups', BUSY),
  play: async ({ canvasElement }) => {
    await checkRoutes(canvasElement);
    const canvas = within(canvasElement);
    const current = currentLink(canvasElement);
    await expect(current).toHaveTextContent('Follow-ups');
    // Only what a person has to decide, not the 40 agents can take.
    await expect(current).toHaveTextContent(/^Follow-ups, 2 to decide2$/);
    await userEvent.click(canvas.getByRole('button', { name: 'Account menu' }));
    const account = await canvas.findByRole('navigation', { name: 'Account' });
    for (const link of within(account).getAllByRole('link')) {
      await expect(link.querySelector('svg.icon path')).toBeInTheDocument();
    }
  },
};

/** @type {StoryObj<typeof Navigation>} */
export const FullSidebarCollapsed = {
  render: fullSidebar,
  beforeEach: () => open('/followups', BUSY),
  play: async ({ canvasElement }) => {
    const nav = await checkRoutes(canvasElement);
    const canvas = within(canvasElement);
    const links = within(nav);
    if (canvas.queryByRole('button', { name: 'Close navigation' })) {
      // A phone's drawer has no compact form.
      await expect(
        canvas.queryByRole('button', { name: 'Collapse sidebar' })
      ).toBeNull();
      return;
    }
    await userEvent.click(
      canvas.getByRole('button', { name: 'Collapse sidebar' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Expand sidebar' })
    ).toHaveAttribute('aria-expanded', 'false');
    for (const { label } of navGroups().flatMap(([, items]) => items)) {
      await expect(
        links.getByRole('link', { name: new RegExp(label) })
      ).toBeVisible();
    }
    await settleFocus();
    canvas.getByRole('button', { name: 'Expand sidebar' }).focus();
    await userEvent.tab();
    await expect(links.getByRole('link', { name: 'Overview' })).toHaveFocus();
    const tip = await links.findByRole('tooltip');
    await expect(tip).toHaveTextContent('Overview');
  },
};

/**
 * The whole sidebar in a window of one size.
 *
 * @param {number} height - Of the window, in px
 * @param {NonNullable<StoryObj<typeof Navigation>['play']>} play - Its check
 * @returns {StoryObj<typeof Navigation>} The story
 */
const windowOf = (height, play) => ({
  render: fullSidebar,
  // With the node, the footer has all its lines.
  beforeEach: () =>
    open('/followups', {
      ...BUSY,
      node: {
        name: 'node-1',
        mode: 'standalone',
        leader: true,
        version: '0.3.0-rc.6',
      },
      chat: { enabled: true },
    }),
  parameters: {
    viewport: {
      options: {
        window: {
          name: `Window (1280 × ${height})`,
          styles: { width: '1280px', height: `${height}px` },
          type: 'desktop',
        },
      },
    },
  },
  globals: { viewport: { value: 'window', isRotated: false } },
  play,
});

/** Every page is in view, down to the last.
 * @type {NonNullable<StoryObj<typeof Navigation>['play']>} */
const allInView = async ({ canvas }) => {
  await expect(globalThis.innerWidth).toBe(1280);
  const nav = await canvas.findByRole('navigation', { name: 'Main' });
  await waitFor(() =>
    expect(nav.scrollHeight).toBeLessThanOrEqual(nav.clientHeight)
  );
  await expect(nav).not.toHaveAttribute('data-more');
};

export const Window900 = windowOf(900, allInView);
export const Window960 = windowOf(960, allInView);

/** Pages out of view fade out at the edge they are behind. */
export const LowWindow = windowOf(640, async ({ canvas }) => {
  const nav = await canvas.findByRole('navigation', { name: 'Main' });
  await waitFor(() => expect(nav).toHaveAttribute('data-more', 'end'));
  await expect(getComputedStyle(nav).maskImage).toMatch(/gradient/);
  nav.scrollTop = nav.scrollHeight;
  await waitFor(() => expect(nav).toHaveAttribute('data-more', 'start'));
});

/** Lanes with two merges waiting and one failed. */
const MERGES = /** @type {any} */ ({
  data: [
    {
      entries: [
        { state: 'waiting' },
        { state: 'needs decision' },
        { state: 'failed', category: 'Failed' },
      ],
    },
  ],
});

/**
 * The Queue link counts waiting merges beside its jobs.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const MergeCounts = {
  beforeEach: () => open('/queue', BUSY),
  render: () =>
    html`<${MergeContext.Provider} value=${MERGES}>
      <div class=${layout.sidebarFrame}><${Navigation} /></div>
    <//>`,
  play: async ({ canvasElement }) => {
    const link = currentLink(canvasElement);
    await expect(link.querySelector('.count')).toHaveTextContent('8');
    await expect(
      within(link).getByRole('img', {
        name: '2 waiting to merge, 1 failed',
      })
    ).toHaveTextContent('2');
    const merge = /** @type {HTMLElement} */ (
      link.querySelector('.merge-count')
    );
    await expect(merge.dataset.tone).toBe('danger');
  },
};

/**
 * On a phone the closed menu button carries a dot for the queues.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const MobileQueueDot = {
  render: () =>
    html`<${MergeContext.Provider} value=${MERGES}>${fullSidebar()}<//>`,
  beforeEach: () => open('/followups', BUSY),
  play: async ({ canvasElement }) => {
    const opener = within(canvasElement).queryByRole('button', {
      name: 'Open navigation',
    });
    if (opener) {
      const dot = opener.querySelector('.merge-dot');
      await expect(dot).toBeVisible();
      // It touches the icon and does not float at the button's corner.
      const icon = opener.querySelector('svg')?.getBoundingClientRect();
      const mark = dot?.getBoundingClientRect();
      await expect(mark?.left).toBeLessThanOrEqual((icon?.right ?? 0) + 1);
      await expect(mark?.bottom).toBeGreaterThanOrEqual((icon?.top ?? 0) - 1);
      await userEvent.click(opener);
      await expect(opener.querySelector('.merge-dot')).toBeNull();
    }
  },
};

/**
 * On a phone the drawer behaves like a dialog: focus moves to its first page,
 * the page behind takes none, and closing it gives focus back.
 *
 * @type {StoryObj<typeof Navigation>}
 */
export const Drawer = {
  render: () =>
    html`<${Shell}
      ><h1 id="page-title" tabindex="-1">Follow-ups</h1>
      <button type="button">Behind the drawer</button><//
    >`,
  beforeEach: () => open('/followups', BUSY),
  play: async ({ canvas, canvasElement }) => {
    const opener = canvas.queryByRole('button', { name: 'Open navigation' });
    if (!opener) {
      return;
    }
    const behind = canvas.getByRole('button', { name: 'Behind the drawer' });
    for (const close of [
      () => userEvent.keyboard('{Escape}'),
      () =>
        userEvent.click(
          canvas.getByRole('button', { name: 'Close navigation' })
        ),
    ]) {
      await userEvent.click(opener);
      await waitFor(() =>
        expect(canvas.getByRole('link', { name: /Overview/ })).toHaveFocus()
      );
      await expect(canvas.queryByRole('tooltip')).toBeNull();
      await expect(behind.closest('[inert]')).not.toBeNull();
      await expect(
        canvasElement.querySelector('.sidebar .footer-who')
      ).toBeVisible();
      await close();
      await waitFor(() => expect(opener).toHaveFocus());
      await expect(behind.closest('[inert]')).toBeNull();
    }
  },
};

/** Nobody has to act on a tunnel without satellites, so it shows no zero.
 * @type {StoryObj<typeof Navigation>} */
export const NoSatellites = {
  beforeEach: () => open('/tunnel', BUSY),
  render: () =>
    html`<${TunnelContext.Provider}
      value=${/** @type {any} */ ({ data: { transport: 'hub', connected: 0, satellites: [] } })}
    >
      <div class=${layout.sidebarFrame}><${Navigation} /></div>
    <//>`,
  play: async ({ canvasElement }) => {
    const link = currentLink(canvasElement);
    await expect(link).toHaveTextContent(/^Tunnel$/);
    await expect(link.querySelector('.count')).toBeNull();
  },
};

/** @type {StoryObj<typeof Navigation>} */
export const ConnectedSatellites = {
  beforeEach: () => open('/tunnel', BUSY),
  render: () =>
    html`<${TunnelContext.Provider}
      value=${
        /** @type {any} */ ({
          data: { transport: 'hub', connected: 3, listening: true },
        })
      }
    >
      <div class=${layout.sidebarFrame}><${Navigation} /></div>
    <//>`,
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link', {
      name: /^Tunnel\s*, 3 satellites connected$/,
    });
    const badge = link.querySelector('.count');
    await expect(badge).toHaveClass('calm');
    await expect(badge?.getBoundingClientRect().height).toBeLessThan(26);
    await expect(link.querySelector('.nav-alarm')).toBeNull();
    await userEvent.hover(link);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent('3 satellites connected');
  },
};

/** @type {StoryObj<typeof Navigation>} */
export const AlertsPage = {
  beforeEach: () => open('/alerts'),
  play: async ({ canvas }) => {
    const observe = canvas.getByRole('list', { name: 'Observe' });
    await expect(
      within(observe).getByRole('link', { name: 'Alerts', current: 'page' })
    ).toBeVisible();
  },
};
