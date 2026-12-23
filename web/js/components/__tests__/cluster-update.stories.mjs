import { expect, fn, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ClusterCard } from '../../pages/updates/cluster.mjs';
import styles from './updates-card.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const version = '0.3.0-rc.4';
const primary = {
  id: 'primary',
  name: 'Primary',
  from: version,
  state: 'waiting',
  channel: 'unavailable',
  steps: [`Verify ${version}`, 'vespiary doctor --json'],
};
const satellites = Array.from({ length: 29 }, (_, index) => ({
  id: String(index),
  name: `satellite-${index + 1}`,
  from: version,
  channel: 'unknown',
  state: 'current',
  steps: [],
}));
const plan = {
  version,
  status: 'preview',
  primary: primary.id,
  nodes: [primary, ...satellites.slice(0, 3)],
};

/** @type {Meta<typeof ClusterCard>} */
export default {
  title: 'Pages/ClusterUpdate',
  component: ClusterCard,
  args: { plan, status: {}, preview: false, setPreview: fn(), change: fn() },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const Preview = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('heading')).toHaveTextContent('3 of 4 ready');
    await expect(canvas.getByRole('heading')).toHaveTextContent(version);
    await expect(
      canvas.getByRole('button', { name: 'unavailable' })
    ).toHaveAccessibleDescription(/sudo vespiary install system-updates/);
    await expect(
      canvas.getByRole('button', { name: 'waiting' })
    ).toHaveAccessibleDescription(/health checks/);
    await expect(
      canvas.getAllByRole('button', { name: 'unknown' })[0]
    ).toHaveAccessibleDescription(/not reported its update channel/);
    await expect(
      canvas.getAllByRole('button', { name: 'current' })[0]
    ).toHaveAccessibleDescription(/target version/);
    const step = canvas.getByText('vespiary doctor --json');
    await expect(step).not.toBeVisible();
    await userEvent.click(canvas.getByText('Planned steps'));
    await expect(step).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Update Primary' })
    );
    await expect(args.change).toHaveBeenCalledWith('start', 'primary');
    await userEvent.click(canvas.getByRole('button', { name: 'Update all' }));
    await expect(args.change).toHaveBeenCalledWith('start');
  },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const NarrowFleet = {
  args: {
    plan: {
      ...plan,
      nodes: [
        { ...primary, name: 'primary-with-a-very-long-hostname.example.org' },
        ...satellites,
      ],
    },
  },
  render: args =>
    html`<div class=${styles.narrow}><${ClusterCard} ...${args} /></div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const panel = canvas.getByRole('region');
    await expect(canvas.getByText('29 of 30 ready')).toBeVisible();
    const nodes = within(canvas.getByRole('list', { name: 'Cluster nodes' }));
    await expect(nodes.getAllByRole('listitem')).toHaveLength(30);
    await expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const StoppedRollout = {
  args: { plan: { ...plan, status: 'cancelled', nodes: [primary] } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'not started' })
    ).toHaveAccessibleDescription(/ended before this node started/);
  },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const OfflineSatellite = {
  args: {
    plan: {
      ...plan,
      nodes: [
        primary,
        {
          ...satellites[0],
          name: 'laptop',
          from: '0.3.0-rc.3',
          channel: 'systemd',
          state: 'offline',
        },
        {
          ...satellites[1],
          from: '0.3.0-rc.3',
          channel: 'systemd',
          state: 'waiting',
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'offline' })
    ).toHaveAccessibleDescription(/Not connected/);
    await expect(
      canvas.queryByRole('button', { name: 'Update laptop' })
    ).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Update satellite-2' })
    ).toBeVisible();
  },
};
