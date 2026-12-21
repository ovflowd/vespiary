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

/** @type {StoryObj<typeof NodesHeader>} */
export const Member = {
  args: { mode: 'member' },
  render: args =>
    html`<${TunnelContext.Provider}
      value=${{ data: { satellites: [{}], connected: 1 } }}
    >
      <${NodesHeader} ...${args} />
    <//>`,
  play: async ({ canvas }) => {
    const tunnel = canvas.getByRole('link', { name: 'Tunnel · 1 connected' });
    const add = canvas.getByRole('button', { name: 'Add node' });
    await expect(tunnel).toHaveAttribute('href', '#/tunnel');
    await expect(add).toBeVisible();
    await expect(tunnel.getBoundingClientRect().height).toBe(
      add.getBoundingClientRect().height
    );
    await expect(canvas.queryByText(note)).toBeNull();
  },
};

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
