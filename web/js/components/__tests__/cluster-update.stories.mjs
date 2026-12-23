import { expect, fn, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ClusterCard } from '../../pages/updates/cluster.mjs';
import styles from './updates-card.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const version = '0.3.0-rc.5';
const old = '0.3.0-rc.4';
const primary = {
  id: 'primary',
  name: 'Primary',
  from: old,
  state: 'waiting',
  channel: 'systemd',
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
    await expect(canvas.getByRole('heading')).toHaveTextContent(
      `Update the cluster to Vespiary ${version}`
    );
    await expect(canvas.getByText('3 of 4 nodes up to date')).toBeVisible();
    await expect(canvas.getByText('Update available')).toBeVisible();
    await expect(canvas.getAllByText('Up to date')).toHaveLength(3);
    // The one node to update is what "Update all" updates.
    await expect(
      canvas.queryByRole('button', { name: 'Update Primary' })
    ).toBeNull();
    const step = canvas.getByText('vespiary doctor --json');
    await expect(step).not.toBeVisible();
    await userEvent.click(canvas.getByText('Planned steps'));
    await expect(step).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Update all' }));
    await expect(args.change).toHaveBeenCalledWith('start');
  },
};

/**
 * Every node runs the version, whatever its channel or its turn in a plan: one
 * line, with nothing to press.
 *
 * @type {StoryObj<typeof ClusterCard>}
 */
export const UpToDate = {
  args: {
    plan: {
      ...plan,
      nodes: [
        { ...primary, from: version, channel: 'unavailable' },
        ...satellites.slice(0, 3),
      ],
    },
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('region', { name: 'Vespiary: up to date' })
    ).toHaveTextContent(`${version} on every node`);
    await expect(canvas.queryByRole('button')).toBeNull();
    await expect(canvas.queryByText(/waiting|unavailable|unknown/i)).toBeNull();
  },
};

/**
 * A primary that already ran the version can fail its check, which is no
 * reason to call the cluster up to date.
 *
 * @type {StoryObj<typeof ClusterCard>}
 */
export const FailedCheck = {
  args: {
    plan: {
      ...plan,
      status: 'failed',
      nodes: [
        {
          ...primary,
          from: version,
          state: 'failed',
          detail: 'vespiary doctor failed',
        },
        satellites[0],
      ],
    },
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.queryByRole('region', { name: 'Vespiary: up to date' })
    ).toBeNull();
    await expect(
      canvas.getByText('Failed · 1 of 2 nodes up to date')
    ).toBeVisible();
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'vespiary doctor failed'
    );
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
    await expect(canvas.getByText('29 of 30 nodes up to date')).toBeVisible();
    const nodes = within(canvas.getByRole('list', { name: 'Cluster nodes' }));
    await expect(nodes.getAllByRole('listitem')).toHaveLength(30);
    await expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const Running = {
  args: {
    plan: {
      ...plan,
      status: 'running',
      nodes: [
        { ...primary, from: old, state: 'healthy' },
        { ...satellites[0], from: old, state: 'draining' },
        { ...satellites[1], from: old, channel: 'systemd', state: 'waiting' },
        { ...satellites[2], from: old, state: 'waiting' },
      ],
    },
  },
  play: async ({ canvas, args }) => {
    await expect(
      canvas.getByText('Updating · 1 of 4 nodes up to date')
    ).toBeVisible();
    await expect(canvas.getByText('Finishing jobs')).toBeVisible();
    await expect(canvas.getByText('Waiting')).toBeVisible();
    await expect(canvas.getByText('Needs setup')).toBeVisible();
    await expect(
      canvas.getByText(/has not said yet how it installs releases/)
    ).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Pause' }));
    await expect(args.change).toHaveBeenCalledWith('pause');
  },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const StoppedRollout = {
  args: { plan: { ...plan, status: 'cancelled', nodes: [primary] } },
  play: async ({ canvas, args }) => {
    await expect(canvas.getByText('Not started')).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Update all' })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Plan again' }));
    await expect(args.setPreview).toHaveBeenCalledWith(true);
  },
};

/** @type {StoryObj<typeof ClusterCard>} */
export const OfflineSatellite = {
  args: {
    plan: {
      ...plan,
      nodes: [
        { ...primary, from: version, state: 'waiting' },
        { ...satellites[0], name: 'laptop', from: old, state: 'offline' },
        { ...satellites[1], from: old, channel: 'systemd', state: 'waiting' },
      ],
    },
  },
  play: async ({ canvas, args }) => {
    await expect(canvas.getByText('Offline')).toBeVisible();
    await expect(canvas.getByText(/Update it once it is back/)).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Update laptop' })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Update satellite-2' })
    );
    await expect(args.change).toHaveBeenCalledWith('start', '1');
  },
};
