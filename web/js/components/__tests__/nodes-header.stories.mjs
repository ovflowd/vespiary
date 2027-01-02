import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { TunnelContext } from '../../lib/tunnel.mjs';
import { NodesHeader } from '../../pages/nodes.mjs';
import { expectLiveAlignment, openStream } from './live-alignment.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof NodesHeader>} */
export default {
  title: 'Pages/NodesHeader',
  component: NodesHeader,
  beforeEach: openStream,
  args: {
    description: 'Machines in this Vespiary.',
    admin: true,
    mode: 'standalone',
    onAdd: () => {},
  },
};

const note = 'No satellites yet: their tunnel status shows on their cards';

/**
 * @param {string} label - Accessible name of the tunnel link
 * @param {{ listening: boolean, connected: number, satellites: { state: string }[] }} data - Tunnel snapshot
 * @returns {StoryObj<typeof NodesHeader>} Nodes with tunnel status
 */
const tunnelStory = (label, data) => ({
  args: { mode: 'member' },
  render: args =>
    html`<${TunnelContext.Provider} value=${{ data }}>
      <${NodesHeader} ...${args} />
    <//>`,
  play: async ({ canvas, canvasElement, userEvent }) => {
    const tunnel = canvas.getByRole('link', { name: label });
    const add = canvas.getByRole('button', { name: 'Add node' });
    const { width, height, top } = tunnel.getBoundingClientRect();
    await expect(tunnel).toHaveAttribute('href', '#/tunnel');
    await expect(tunnel).toHaveTextContent(/^$/);
    await expect(getComputedStyle(tunnel).borderTopColor).toBe(
      'rgba(0, 0, 0, 0)'
    );
    await expect(add).toBeVisible();
    await expect(width).toBe(height);
    await expect(height).toBeGreaterThanOrEqual(38);
    await expect(height).toBe(add.getBoundingClientRect().height);
    await expect(top).toBe(add.getBoundingClientRect().top);
    await expectLiveAlignment(
      canvasElement,
      canvas.getByRole('heading', { name: 'Nodes' })
    );
    await expect(canvas.queryByText(note)).toBeNull();
    await userEvent.hover(tunnel);
    const tooltip = await canvas.findByRole('tooltip', { name: label });
    await expect(tooltip).toBeVisible();
    await userEvent.unhover(tunnel);
    await userEvent.keyboard('{Escape}');
  },
});

export const Listening = tunnelStory('Tunnel: listening, 1 connected', {
  listening: true,
  connected: 1,
  satellites: [{ state: 'connected' }],
});

export const Idle = tunnelStory('Tunnel: idle, 0 connected', {
  listening: false,
  connected: 0,
  satellites: [{ state: 'down' }],
});

export const Degraded = tunnelStory('Tunnel: degraded, 0 connected', {
  listening: true,
  connected: 0,
  satellites: [{ state: 'reconnecting' }],
});

/** @type {StoryObj<typeof NodesHeader>} */
export const Standalone = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expectLiveAlignment(
      canvasElement,
      canvas.getByRole('heading', { name: 'Nodes' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Add node' })
    ).toBeVisible();
  },
};

/**
 * @param {{canvasElement: HTMLElement}} context - A node list without join controls
 */
const noJoin = async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  await expect(canvas.queryByRole('button', { name: 'Add node' })).toBeNull();
  await expect(canvas.queryByText(note)).toBeNull();
};

/** @type {StoryObj<typeof NodesHeader>} */
export const Satellite = {
  args: { mode: 'satellite' },
  play: async context => {
    await noJoin(context);
    await expect(
      context.canvas.getByRole('link', { name: 'Tunnel settings' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof NodesHeader>} */
export const NonAdmin = {
  args: { admin: false },
  play: async context => {
    await noJoin(context);
    await expect(
      context.canvas.queryByRole('link', { name: 'Tunnel settings' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof NodesHeader>} */
export const Loading = {
  args: { mode: undefined },
  play: noJoin,
};
