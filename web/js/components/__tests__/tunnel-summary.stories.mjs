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
  transport: 'hub',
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
  title: 'Pages/Tunnel',
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({ calls: day.calls, requests: {}, traffic: day });
    return () => {
      globalThis.fetch = real;
    };
  },
  component: TunnelSummary,
  subcomponents: { TunnelSettings },
  args: { onAdd: () => {}, view },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const NoSatellites = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('heading', { name: 'Tunnel', level: 1 })
    ).toBeVisible();
    await expect(canvas.getByText('Listening')).toBeVisible();
    await expect(canvas.getByText('No connection events yet')).toBeVisible();
    await expect(canvas.getByText('No satellites connected')).toBeVisible();
    await expect(
      canvas.getAllByRole('button', { name: 'Add a node' })
    ).toHaveLength(2);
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
export const Errors = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('reconnecting')).toBeVisible();
    await expect(canvas.getByText('down')).toBeVisible();
    await userEvent.click(
      canvas.getByText('Calls by operation or path · last day')
    );
    await expect(
      canvas.getByText('health', { selector: 'details[open] *' })
    ).toBeVisible();
  },
  args: {
    view: {
      ...view,
      connected: 1,
      satellites,
      events,
      traffic: { hour: day, day },
    },
  },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const Healthy = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const table = within(
      canvas.getByRole('table', { name: 'Satellite connections' })
    );
    const totals = await table.findAllByText('15');
    await expect(totals[0]).toBeVisible();
    const log = canvas.getByRole('region', { name: 'Connection history' });
    log.scrollIntoView();
    log.scrollTop = log.scrollHeight;
    const older = await within(log).findByText('Loaded 8 more');
    await expect(older).toBeInTheDocument();
  },
  args: {
    view: {
      ...view,
      connected: 2,
      events: Array.from({ length: 20 }, (_, i) => ({
        ...events[1],
        at: now - i * 60000,
      })),
      satellites: [
        satellites[0],
        { ...satellites[0], id: 'n2', name: 'Build' },
      ],
      traffic: {
        hour: {
          ...day,
          errors: 0,
          bytesIn: 42000,
          bytesOut: 94000,
          calls: { health: { total: 15, failed: 0, timedOut: 0 } },
        },
        day: {
          ...day,
          errors: 0,
          calls: { health: { total: 15, failed: 0, timedOut: 0 } },
        },
      },
    },
  },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const Loading = { args: { view: null } };

/** @type {StoryObj<typeof TunnelSummary>} */
export const Satellite = {
  args: {
    view: {
      transport: 'tunnel',
      state: 'connecting',
      primary: 'primary.example.org',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('heading', { name: 'Primary connection', level: 2 })
    ).toBeVisible();
    await expect(canvas.getByText('connecting')).toBeVisible();
  },
};
