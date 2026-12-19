import { expect, userEvent, within } from 'storybook/test';

import { TunnelSettings, TunnelSummary } from '../tunnel-summary.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const now = Date.now();
const empty = {
  bytesIn: 0,
  bytesOut: 0,
  total: 0,
  errors: 0,
  calls: {},
  requests: {},
};
const view = {
  listening: true,
  authentication: 'Bearer token bound to the joined node',
  url: 'wss://vespiary.example.org/base/api/v1/cluster/tunnel',
  connected: 0,
  satellites: [],
  traffic: { hour: empty, day: empty },
  events: [],
  trackedSince: now - 86400000,
};

/** @type {Meta<typeof TunnelSummary>} */
export default {
  title: 'Components/TunnelSummary',
  component: TunnelSummary,
  subcomponents: { TunnelSettings },
  args: { onAdd: () => {}, view },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const NoSatellites = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('No satellites connected')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Add a node' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Tunnel settings' })
    ).toHaveAttribute('href', '#/settings/cluster/tunnel');
  },
};

const satellites = [
  {
    id: 'n1',
    name: 'Studio',
    state: 'connected',
    latencyMs: 12,
    since: now - 90000,
    lastReconnect: now - 90000,
  },
  {
    id: 'n2',
    name: 'Build',
    state: 'reconnecting',
    version: '0.3.0',
    lastReconnect: now - 3600000,
  },
  { id: 'n3', name: 'Laptop', state: 'down', version: '0.3.0' },
];
const events = [
  {
    nodeId: 'n2',
    at: now - 5000,
    event: 'disconnected',
    reason: 'missed-pong',
  },
  { nodeId: 'n1', at: now - 90000, event: 'connected', reason: 'resumed' },
];
const day = {
  ...empty,
  bytesIn: 123456,
  bytesOut: 456789,
  total: 15,
  errors: 3,
  calls: { health: { total: 15, failed: 1, timedOut: 2 } },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const Several = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('reconnecting')).toBeVisible();
    await expect(canvas.getByText('down')).toBeVisible();
    await userEvent.click(
      canvas.getByText('Calls by operation or path · last day')
    );
    await expect(canvas.getByText('health')).toBeVisible();
  },
  args: {
    view: {
      ...view,
      connected: 1,
      satellites,
      events,
      traffic: { hour: empty, day },
    },
  },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const Errors = {
  args: {
    view: {
      ...view,
      listening: false,
      events,
      satellites: satellites.slice(2),
      traffic: { hour: day, day },
    },
  },
};
