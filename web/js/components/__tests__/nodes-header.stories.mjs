import { expect, within } from 'storybook/test';

import { NodesHeader } from '../../pages/nodes.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof NodesHeader>} */
export default {
  title: 'Pages/NodesHeader',
  component: NodesHeader,
  args: {
    description: 'Machines in this Vespiary.',
    admin: true,
    mode: 'standalone',
    onAdd: () => {},
  },
};

const note = 'No satellites yet: their tunnel status shows on their cards';

/** @type {StoryObj<typeof NodesHeader>} */
export const WithSatellite = {
  args: { nodes: [{ role: 'primary' }, { role: 'satellite' }] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('link', { name: 'Tunnel settings' })
    ).toHaveAttribute('href', '#/settings/cluster');
    await expect(canvas.queryByText(note)).toBeNull();
  },
};

/** @type {StoryObj<typeof NodesHeader>} */
export const Standalone = {
  args: { nodes: [{ role: 'primary' }] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Add node' })
    ).toBeVisible();
    await expect(canvas.getByText(note)).toBeVisible();
  },
};
