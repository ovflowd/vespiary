import { expect, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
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
  pool:
    index === 0
      ? { hostFree: 8 * 2 ** 30, reserve: 2 * 2 ** 30, enforcedMax: null }
      : null,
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
    const samples = [20, 40].map((cpuPct, i) => ({
      at: Date.now() - (2 - i) * 60_000,
      cpuPct,
    }));
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/cluster/status'
        ? { nodes, mode: 'member', nodeId: nodes[0].id }
        : {
            jobs: [],
            samples: path.includes('/samples') ? samples : [],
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

/** Each section of a card starts below the one before it.
 * @param {Element} card - A node card */
const expectStacked = async card => {
  const boxes = [...card.children]
    .map(child => child.getBoundingClientRect())
    .filter(box => box.height);
  for (const [i, box] of boxes.slice(1).entries()) {
    await expect(box.top).toBeGreaterThanOrEqual(boxes[i].bottom);
  }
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
    const stats = cards.map(card => card.querySelector('.node-card-stats'));
    await expect(stats[0]).toHaveTextContent(
      'Host free8.0 GiB, 2.0 GiB kept aside'
    );
    await expect(stats[0]).toHaveTextContent('Kernel limitNot enforced');
    await expect(stats[1]).toHaveTextContent('Host freeNo recent reading');
    await waitFor(() =>
      expect(canvasElement.querySelectorAll('.chart-figure')).toHaveLength(5)
    );
    for (const card of cards) {
      await expectStacked(card);
    }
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
export const StableIntegrationTabs = {
  beforeEach: () => {
    const previous = location.value;
    const url = window.location.href;
    navigate('/integrations/installed', { replace: true });
    return () => {
      window.history.replaceState(null, '', url);
      location.value = previous;
    };
  },
  render: () =>
    html`<${IntegrationsPage} section=${location.value.path.split('/')[2]} />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Add integration' })
    ).toBeVisible();
    const tabs = canvas.getByRole('tablist', { name: 'Integrations' });
    const top = tabs.getBoundingClientRect().top;
    const marketplace = canvas.queryByRole('tab', { name: 'Marketplace' });
    if (marketplace) {
      await userEvent.click(marketplace);
    } else {
      await userEvent.selectOptions(
        canvas.getByRole('combobox', { name: 'More Integrations' }),
        'marketplace'
      );
    }
    await waitFor(() =>
      expect(canvas.getByRole('tabpanel').id).toBe('panel-marketplace')
    );
    await expect(tabs.getBoundingClientRect().top).toBe(top);
    await expect(
      canvas.queryByRole('button', { name: 'Add integration' })
    ).toBeNull();
  },
};

/** @type {StoryObj} */
export const Profile = {
  render: () => html`<${ProfilePage} notifications />`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('heading', { name: 'Quiet hours' });
    await canvas.findByRole('heading', { name: 'This browser' });
    const cards = [...canvasElement.querySelectorAll('.preference-card')];
    await expect(
      cards.map(card => card.querySelector('h2, h3')?.textContent)
    ).toEqual(['This browser', 'Channels', 'Categories', 'Quiet hours']);
    await expectCardGaps(cards, 3);
    await expectPagePadding(cards[3]);
  },
};
