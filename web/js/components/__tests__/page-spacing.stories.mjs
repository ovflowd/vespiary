import { expect, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { IntegrationsPage } from '../../pages/integrations.mjs';
import { NodesPage } from '../../pages/nodes.mjs';
import { ProfilePage } from '../../pages/profile.mjs';
import { expectCardGaps, expectPagePadding, main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const nodes = Array.from({ length: 5 }, (_, index) => ({
  id: `node-${index}`,
  name: `Worker ${index}`,
  role: 'member',
  version: '0.3.0',
  platform: 'linux',
}));

/** @type {Meta} */
export default {
  title: 'Pages/CardSpacing',
  component: NodesPage,
  subcomponents: { IntegrationsPage, ProfilePage },
  decorators: [main],
  beforeEach: () => {
    const key = 'vespiary.integrations.view';
    const previous = localStorage.getItem(key);
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/cluster/status'
        ? { nodes, mode: 'member', nodeId: nodes[0].id }
        : {
            jobs: [],
            samples: [],
            nodes: [],
            channels: [],
            integrations: [],
            connected: ['web'],
            value: { nodeModels: [] },
          }
    );
    return () => {
      get.mockRestore();
      if (previous === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, previous);
      }
    };
  },
};

/** @type {StoryObj} */
export const Nodes = {
  render: () => html`<${NodesPage} />`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('heading', { name: 'Worker 4' });
    const cards = [
      ...canvasElement.querySelectorAll('.node-grid > .node-card'),
    ];
    await expect(cards).toHaveLength(5);
    await expectCardGaps(cards, 1);
    await expectPagePadding(cards[4]);
  },
};

/** @type {StoryObj} */
export const Integrations = {
  render: () => html`<${IntegrationsPage} section="chat" />`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('No channels yet');
    const cards = [
      ...canvasElement.querySelectorAll('[role="tabpanel"] .card'),
    ];
    await expect(cards).toHaveLength(2);
    await expectCardGaps(cards, 1);
    await expectPagePadding(cards[1]);
  },
};

/** @type {StoryObj} */
export const Profile = {
  render: () => html`<${ProfilePage} notifications />`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('heading', { name: 'Quiet hours' });
    const cards = [...canvasElement.querySelectorAll('.preference-card')];
    await expect(cards).toHaveLength(3);
    await expectCardGaps(cards, 2);
    await expectPagePadding(cards[2]);
  },
};
