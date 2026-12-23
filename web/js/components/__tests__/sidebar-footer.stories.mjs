import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { connection } from '../../lib/live.mjs';
import { authState } from '../../lib/session.mjs';
import { status } from '../../lib/status.mjs';
import { SidebarFooter } from '../layout.mjs';
import { notificationTotals } from '../notifications.mjs';
import { FooterIdentity, initials } from '../user-link.mjs';
import styles from './sidebar-footer.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ConnectionState } from '../../types.d.ts' */

/**
 * Sets what the footer reads for a story, and puts it back after.
 *
 * @param {{ state?: ConnectionState, node?: object | null, count?: number,
 * unread?: boolean, person?: { id: string, name: string } | null }} values -
 * The stream's state, this node, what is new, and who is signed in
 * @returns {() => void} Puts everything back
 */
const given = values => {
  const { state = 'open', node = null, count = 0, unread, person } = values;
  const before = {
    totals: notificationTotals.value,
    state: connection.value,
    status: status.value,
    auth: authState.value,
  };
  notificationTotals.value = {
    count,
    critical: 0,
    activityUnread: Boolean(unread),
  };
  connection.value = state;
  status.value = /** @type {any} */ (
    node ? { node, chat: { enabled: true } } : null
  );

  if (person !== undefined && authState.value?.user) {
    authState.value = {
      ...authState.value,
      user: { ...authState.value.user, person },
    };
  }

  return () => {
    notificationTotals.value = before.totals;
    connection.value = before.state;
    status.value = before.status;
    authState.value = before.auth;
  };
};

const LEADER = {
  name: 'vespiary',
  mode: 'standalone',
  leader: true,
  version: '0.3.0-rc.3',
};

/** @type {Meta<typeof SidebarFooter>} */
export default {
  title: 'Navigation/SidebarFooter',
  component: SidebarFooter,
  subcomponents: { FooterIdentity },
  render: () =>
    html`<div class=${styles.footer}>
      <${SidebarFooter} />
    </div>`,
};

/**
 * Live, on the leader: the dot, the node's name and version, its mode and
 * role, then the person with the theme and sign-out buttons.
 *
 * @type {StoryObj<typeof SidebarFooter>}
 */
export const Leader = {
  beforeEach: () =>
    given({ node: LEADER, person: { id: 'p_1', name: 'Claudio Wunder' } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('status')).toHaveTextContent('Live');
    await expect(canvas.getByText('vespiary')).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'v0.3.0-rc.3 release notes' })
    ).toHaveAttribute(
      'href',
      'https://github.com/ovflowd/vespiary/releases/tag/v0.3.0-rc.3'
    );
    await expect(canvas.getByText('CW')).toBeVisible();
    const name = canvas.getByText('Claudio Wunder');
    await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
    const bell = canvas.getByRole('button', { name: /Notifications/ });
    await expect(bell.getBoundingClientRect().top).toBeGreaterThan(
      name.getBoundingClientRect().bottom
    );
    await expect(canvas.getByRole('button', { name: 'Chat' })).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Change theme' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Sign out' })
    ).toBeVisible();
  },
};

const longName = 'Alexandra Catherine Montgomery-Wellington';

/** @type {StoryObj<typeof SidebarFooter>} */
export const LongName = {
  beforeEach: () =>
    given({ node: LEADER, count: 126, person: { id: 'p_1', name: longName } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const name = canvas.getByText(longName);
    await expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
    await expect(
      canvas.getByRole('link', { name: 'Open your profile' })
    ).toHaveAccessibleDescription(`${longName} · owner`);
    const actions = canvasElement.querySelectorAll('.footer-actions button');
    await expect(actions).toHaveLength(4);
    for (const action of actions) {
      await expect(action).toHaveAttribute('aria-label');
    }
    const bell = canvas.getByRole('button', {
      name: 'Notifications, 126 need attention',
    });
    await expect(bell).toHaveTextContent('126');
    const chat = canvas.getByRole('button', { name: 'Chat' });
    await expect(
      canvas.getByText('126').getBoundingClientRect().right
    ).toBeLessThanOrEqual(chat.getBoundingClientRect().left);
    await expect(bell.getBoundingClientRect().top).toBe(
      chat.getBoundingClientRect().top
    );
  },
};

/** @type {StoryObj<typeof SidebarFooter>} */
export const Icons = {
  beforeEach: LongName.beforeEach,
  render: () =>
    html`<div class=${`${styles.footer} ${styles.icons}`}>
      <${SidebarFooter} />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = canvas.getByRole('button', { name: /Notifications/ });
    const chat = canvas.getByRole('button', { name: 'Chat' });
    await expect(chat.getBoundingClientRect().top).toBeGreaterThan(
      bell.getBoundingClientRect().bottom
    );
    await expect(canvas.getByText('AM')).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Open your profile' })
    ).toHaveAttribute('href', '#/profile');
  },
};

/**
 * The profile and account shortcuts are keyboard accessible.
 *
 * @type {StoryObj<typeof SidebarFooter>}
 */
export const ProfileLink = {
  beforeEach: () =>
    given({ node: LEADER, person: { id: 'p_1', name: 'Claudio Wunder' } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const who = canvas.getByRole('link', { name: 'Open your profile' });
    for (let step = 0; step < 5 && document.activeElement !== who; step++) {
      await userEvent.tab();
    }
    await expect(who).toHaveFocus();
    await expect(who).toHaveAccessibleDescription('Claudio Wunder · owner');
    await expect(who).toHaveAttribute('href', '#/profile');
    await expect(who.querySelector('.icon')).toBeNull();
    await expect(canvas.getByText('owner')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Account menu' }));
    await expect(
      canvas.getByRole('link', { name: 'Sessions' })
    ).toHaveAttribute('href', '#/profile/sessions');
    await expect(
      canvas.getByRole('link', { name: 'Profile and passkeys' })
    ).toHaveAttribute('href', '#/profile');
  },
};

/**
 * Reconnecting on a satellite: the state is spelt out, not only coloured,
 * on the second line, so the node's name keeps the first.
 *
 * @type {StoryObj<typeof SidebarFooter>}
 */
export const Reconnecting = {
  beforeEach: () =>
    given({
      state: 'connecting',
      node: {
        name: 'gpu-box',
        mode: 'satellite',
        leader: false,
        version: '0.3.0',
      },
    }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('status')).toHaveTextContent('Reconnecting…');
    const tags = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.footer-tags')
    );
    await expect(tags).toHaveTextContent('Reconnecting…');
    await expect(tags).toHaveTextContent('satellite');
    const name = canvas.getByText('gpu-box');
    await expect(name).toBeVisible();
    await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
  },
};

/**
 * Offline before the first status: no node yet, and a token without a
 * person shows its own label.
 *
 * @type {StoryObj<typeof SidebarFooter>}
 */
export const OfflineNoPerson = {
  beforeEach: () => given({ state: 'offline', person: null }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // The word follows its dot where no name does.
    const state = canvas.getByRole('status');
    await expect(canvas.getByText('Offline')).toBeVisible();
    await expect(state).toHaveTextContent('Offline');
    await expect(canvasElement.querySelector('.footer-tags')).toBeNull();
    await expect(
      canvas.getByRole('link', { name: 'Open your profile' })
    ).toHaveAttribute('href', '#/profile');
    await expect(canvas.getByText('ST')).toBeVisible();
  },
};

/**
 * Initials: first and last word, or a single word's first two letters.
 *
 * @type {StoryObj<typeof SidebarFooter>}
 */
export const Initials = {
  render: () => html`<p>${initials('Ana Clara Castro')}</p>`,
  play: async () => {
    await expect(initials('Ana Clara Castro')).toBe('AC');
    await expect(initials('story')).toBe('ST');
    await expect(initials('  ')).toBe('?');
  },
};

/** The bell has one mark: how much waits, or that there is news.
 * @type {StoryObj<typeof SidebarFooter>} */
export const BellWithCount = {
  beforeEach: () => given({ node: LEADER, count: 12, unread: true }),
  play: async ({ canvas }) => {
    const bell = canvas.getByRole('button', {
      name: 'Notifications, 12 need attention, unread activity',
    });
    await expect(bell.querySelector('.count')).toHaveTextContent('12');
    await expect(bell.querySelector('.inbox-dot')).toBeNull();
  },
};

/** @type {StoryObj<typeof SidebarFooter>} */
export const BellWithNews = {
  beforeEach: () => given({ node: LEADER, unread: true }),
  play: async ({ canvas }) => {
    const bell = canvas.getByRole('button', { name: /unread activity$/ });
    await expect(bell.querySelector('.count')).toBeNull();
    await expect(bell.querySelector('.inbox-dot')).toBeVisible();
  },
};
