import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { connection } from '../../lib/live.mjs';
import { authState } from '../../lib/session.mjs';
import { status } from '../../lib/status.mjs';
import { initials, SidebarFooter } from '../layout.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { ConnectionState } from '../../types.d.ts' */

/**
 * Sets what the footer reads for a story, and puts it back after.
 *
 * @param {{ state?: ConnectionState, node?: object | null,
 * person?: { id: string, name: string } | null }} values - The stream's
 * state, this node, and who is signed in
 * @returns {() => void} Puts everything back
 */
const given = ({ state = 'open', node = null, person }) => {
  const before = {
    state: connection.value,
    status: status.value,
    auth: authState.value,
  };
  connection.value = state;
  status.value = /** @type {any} */ (node ? { node } : null);

  if (person !== undefined && authState.value?.user) {
    authState.value = {
      ...authState.value,
      user: { ...authState.value.user, person },
    };
  }

  return () => {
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
  render: () =>
    html`<div
      style="width: 15rem; padding: 1rem 0.75rem; background: var(--surface); border: 1px solid var(--border); display: flex; flex-direction: column"
    >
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
    await expect(
      canvas.getByRole('button', { name: 'Change theme' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Sign out' })
    ).toBeVisible();
  },
};

/**
 * The full name and the passkey a person signed in with are in the tooltip
 * of their name, which the keyboard reaches.
 *
 * @type {StoryObj<typeof SidebarFooter>}
 */
export const PasskeyTooltip = {
  beforeEach: () =>
    given({ node: LEADER, person: { id: 'p_1', name: 'Claudio Wunder' } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const who = canvas.getByRole('button', { name: /Claudio Wunder/ });
    for (let step = 0; step < 5 && document.activeElement !== who; step++) {
      await userEvent.tab();
    }
    await expect(who).toHaveFocus();
    await expect(who).toHaveAccessibleDescription(
      'Claudio Wunder · Passkey: story'
    );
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
    await expect(canvas.getByRole('status')).toHaveTextContent('Offline');
    await expect(canvasElement.querySelector('.footer-tags')).toHaveTextContent(
      'Offline'
    );
    await expect(canvas.queryByRole('link')).toBeNull();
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
