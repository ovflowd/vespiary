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

/** @type {StoryObj<typeof NodesHeader>} */
export const Standalone = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Add node' })
    ).toBeVisible();
  },
};
