import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, connection, disconnectLive } from '../../lib/live.mjs';
import { TunnelContext, useTunnel } from '../../lib/tunnel.mjs';
import { NodesHeader } from '../../pages/nodes.mjs';
import { TunnelPage } from '../../pages/tunnel.mjs';
import { Navigation } from '../navigation.mjs';
import { RecentConnections } from '../recent-connections.mjs';
import {
  Connections,
  TunnelSettings,
  TunnelSummary,
} from '../tunnel-summary.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { Markup } from '../../types.d.ts' */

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
  beforeEach: ({ args }) => {
    const real = globalThis.fetch;
    globalThis.fetch = async url =>
      String(url).includes('/sessions')
        ? Response.json({
            from: now - 86400000,
            to: now,
            sessions: [],
            activity: [],
            ...args.view?.history,
          })
        : Response.json({ calls: day.calls, requests: {}, traffic: day });
    return () => {
      globalThis.fetch = real;
    };
  },
  component: TunnelSummary,
  parameters: { layout: 'fullscreen' },
  decorators: [story => html`<div class="main">${story()}</div>`],
  subcomponents: { TunnelSettings, Connections, RecentConnections },
  args: { onAdd: () => {}, view },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const NoSatellites = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('No satellite has joined yet.')
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Add node' })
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
/** The primary connects to it over SSH, and cannot at the moment. */
const cutOff = {
  id: 'n4',
  name: 'Cloud',
  state: 'down',
  version: '0.4.0',
  forward: {
    target: 'ubuntu@203.0.113.7',
    state: 'down',
    since: now - 720000,
    error:
      'The machine does not answer the primary (Connection timed out). Is it on, and can the primary open this address? If the address changed, add the machine again over SSH.',
  },
};
const live = {
  id: 'a',
  nodeId: 'n1',
  connectedAt: now - 90000,
  disconnectedAt: null,
  durationMs: 90000,
  remoteKind: 'IPv4',
  minMs: 8,
  maxMs: 22,
  version: '0.3.0',
};
const ended = {
  ...live,
  id: 'b',
  nodeId: 'n2',
  connectedAt: now - 660000,
  disconnectedAt: now - 180000,
  durationMs: 480000,
  reason: 'network lost',
};
const activity = [
  {
    nodeId: 'n1',
    uptime: [1, 1, 1, 0, 0.2, 1, 1, 0.5, 0, 1, 1, 1],
    reconnects: 3,
  },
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
    await expect(canvas.getByText('Reconnecting')).toBeVisible();
    await expect(canvas.getByText('Down')).toBeVisible();
    await expect(canvas.getByText('SSH connection down')).toBeVisible();
    const removed = await canvas.findByText('Retired worker');
    await expect(removed).toBeVisible();
    await expect(canvas.getByText('Left the cluster')).toBeVisible();
    const trigger = canvas.getByRole('button', {
      name: /15 calls by operation.*last day/,
    });
    await userEvent.click(trigger);
    const dialog = within(canvas.getByRole('dialog'));
    await expect(
      dialog.getByRole('rowheader', { name: 'health' })
    ).toBeVisible();
    canvas
      .getByRole('dialog')
      .dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(trigger).toHaveFocus());
  },
  args: {
    view: {
      ...view,
      connected: 1,
      satellites: [...satellites, cutOff],
      history: {
        sessions: [
          {
            ...ended,
            nodeId: 'retired',
            nodeName: 'Retired worker',
            reason: 'drained and removed',
          },
        ],
      },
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
    const log = await canvas.findByRole('table', {
      name: 'Recent connections',
    });
    await expect(within(log).getByText('Connected')).toBeVisible();
    // Times and states are text, so only real controls take the keyboard.
    await expect(
      canvasElement.querySelectorAll('td [tabindex="0"], td button')
    ).toHaveLength(0);
    await expect(
      canvas.getByRole('link', { name: 'View all' })
    ).toHaveAttribute('href', '#/tunnel?history=all&node=');
    await userEvent.selectOptions(canvas.getByLabelText('Time range'), '0');
    await expect(canvas.getByLabelText('Time range')).toHaveValue('0');
  },
  args: {
    view: {
      ...view,
      connected: 2,
      history: { sessions: [live] },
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

/** Mount all three readers of the signed-in dashboard's tunnel resource.
 * @returns {Markup} Tunnel status surfaces
 */
const TunnelRefreshPreview = () => {
  const tunnel = useTunnel();
  return html`<${TunnelContext.Provider} value=${tunnel}>
    <section aria-label="Nodes preview">
      <${NodesHeader}
        admin
        mode="member"
        description="Machines in this Vespiary."
        onAdd=${() => {}}
      />
    </section>
    <${TunnelPage} />
    <${Navigation} />
  <//>`;
};

let tunnelEvents = new EventTarget();

/** @type {StoryObj<typeof TunnelSummary>} */
export const RecoversAfterFailedRefresh = {
  render: () => html`<${TunnelRefreshPreview} />`,
  beforeEach: ({ args }) => {
    const fetch = globalThis.fetch;
    const stream = api.stream;
    const previousConnection = connection.value;
    tunnelEvents = new EventTarget();
    const events = Object.assign(tunnelEvents, {
      readyState: EventSource.OPEN,
      close: () => {},
    });
    let reads = 0;
    api.stream = () => /** @type {EventSource} */ (events);
    globalThis.fetch = async (url, options) => {
      if (!String(url).endsWith('/api/v1/cluster/tunnel')) {
        return fetch(url, options);
      }
      reads += 1;
      return reads === 2
        ? Response.json({}, { status: 503 })
        : Response.json(args.view);
    };
    connectLive();
    events.dispatchEvent(new Event('open'));
    return () => {
      disconnectLive();
      connection.value = previousConnection;
      api.stream = stream;
      globalThis.fetch = fetch;
    };
  },
  args: { view: { ...view, connected: 1, satellites: [satellites[0]] } },
  play: async ({ canvas, step, userEvent: interact }) => {
    const sidebar = within(canvas.getByRole('navigation', { name: 'Main' }));
    const cases = [
      {
        name: 'Successful snapshot shows 1 connected',
        nodes: 'Tunnel: listening, 1 connected',
        sidebarName: /^Tunnel\s*, 1 satellite connected$/,
        badge: '1',
        stat: /^Satellites connected\s*1\s*of 1$/,
      },
      {
        name: 'Failed refresh shows degraded with a dash',
        refresh: () => {
          tunnelEvents.dispatchEvent(
            new MessageEvent('node.tunnel', {
              data: JSON.stringify({ type: 'node.tunnel', data: {} }),
            })
          );
        },
        nodes: 'Tunnel: degraded',
        sidebarName: /^Tunnel\s*, needs attention$/,
        badge: null,
        stat: /^Satellites connected\s*—$/,
      },
      {
        name: 'Successful retry restores 1 connected',
        refresh: () =>
          interact.click(canvas.getByRole('button', { name: 'Try again' })),
        nodes: 'Tunnel: listening, 1 connected',
        sidebarName: /^Tunnel\s*, 1 satellite connected$/,
        badge: '1',
        stat: /^Satellites connected\s*1\s*of 1$/,
      },
    ];
    for (const { name, refresh, nodes, sidebarName, badge, stat } of cases) {
      await step(name, async () => {
        await refresh?.();
        const icon = await canvas.findByRole('link', { name: nodes });
        icon.scrollIntoView({ block: 'center' });
        await interact.hover(icon);
        const tooltip = await canvas.findByRole('tooltip', { name: nodes });
        await expect(tooltip).toBeVisible();
        await interact.unhover(icon);
        await interact.keyboard('{Escape}');
        const entry = sidebar.getByRole('link', { name: sidebarName });
        await expect(entry).toBeVisible();
        await expect(entry.querySelector('.count')?.textContent ?? null).toBe(
          badge
        );
        await expect(
          canvas.getByText('Satellites connected').closest('.stat')
        ).toHaveTextContent(stat);
      });
    }
    await expect(canvas.queryByRole('alert')).toBeNull();
  },
};

/** @type {StoryObj<typeof TunnelSummary>} */
export const Loading = { args: { view: null } };

/** @type {StoryObj<typeof TunnelSummary>} */
export const Flapping = {
  args: {
    view: {
      ...view,
      satellites,
      connected: 1,
      history: { sessions: [live, ended], activity },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = await canvas.findByText('3 reconnects');
    await expect(badge).toBeVisible();
    // The same word in both tables.
    await expect(canvas.getAllByText('Reconnecting')).toHaveLength(2);
  },
};
const many = Array.from({ length: 25 }, (_, i) => ({
  ...satellites[0],
  id: String(i),
  name: `Worker ${i}`,
}));
/** @type {StoryObj<typeof TunnelSummary>} */
export const ManyNodes = {
  args: {
    view: {
      ...view,
      connected: 25,
      satellites: many,
      history: {
        sessions: many
          .slice(0, 8)
          .map(node => ({ ...live, id: node.id, nodeId: node.id })),
        more: true,
      },
    },
  },
};

/** Isolate the card from the listener statistics.
 * @param {typeof satellites} nodes - Available filters
 * @param {boolean} [offline] - End the last session
 * @returns {StoryObj<typeof TunnelSummary>} Recent connections story
 */
const recent = (nodes, offline = false) => ({
  render: () => html`<${Connections} nodes=${nodes} />`,
  args: {
    view: {
      ...view,
      history: {
        sessions: nodes.map(({ id }, i) => ({
          ...live,
          id,
          nodeId: id,
          connectedAt: now - 86400000,
          disconnectedAt:
            offline && i === nodes.length - 1 ? now - 7200000 : null,
        })),
        activity: nodes.map(({ id }, i) => ({
          nodeId: id,
          uptime:
            offline && i === nodes.length - 1
              ? [...Array(11).fill(1), 0]
              : Array(12).fill(1),
        })),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    if (!nodes.length) {
      const emptyState = await canvas.findByText('No sessions in this range.');
      await expect(emptyState).toBeVisible();
      return;
    }
    const table = await canvas.findByRole('table', {
      name: 'Recent connections',
    });
    await expect(within(table).getAllByRole('rowheader')).toHaveLength(
      nodes.length
    );
    await expect(
      canvas.queryAllByRole('combobox', { name: 'Node' })
    ).toHaveLength(nodes.length > 1 ? 1 : 0);
    await expect(
      within(table).getAllByLabelText(/Connected \(100%\)/u)
    ).toHaveLength(nodes.length * 12 - Number(offline));
    if (offline) {
      await expect(within(table).getByText('Down')).toBeVisible();
      await expect(within(table).getByText('92%')).toBeVisible();
    }
  },
});

export const OneNode = recent(satellites.slice(0, 1));
export const ThreeNodes = recent(satellites);
export const OneDisconnected = recent(satellites, true);
export const Empty = recent([]);

/** Satellites over traffic, each as wide as the page, so neither is half empty.
 * @param {typeof satellites} nodes - Satellites to render
 * @param {boolean} startup - Whether both rolling windows cover startup
 * @returns {StoryObj<typeof TunnelSummary>} Tunnel layout story
 */
const cardLayout = (nodes, startup) => ({
  args: {
    view: {
      ...view,
      connected: nodes.filter(node => node.state === 'connected').length,
      satellites: nodes,
      traffic: {
        hour: day,
        day,
        startedAt: now - (startup ? 90000 : 86400000),
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const satellitesCard = canvas.getByRole('region', { name: 'Satellites' });
    const trafficCard = canvas.getByRole('region', { name: 'Traffic' });
    const table = within(
      canvas.getByRole('table', { name: 'Satellite connections' })
    );
    await waitFor(() =>
      expect(table.getAllByText('15')).toHaveLength(nodes.length)
    );
    const satelliteBounds = satellitesCard.getBoundingClientRect();
    const trafficBounds = trafficCard.getBoundingClientRect();
    await expect(trafficBounds.top).toBeGreaterThan(satelliteBounds.bottom);
    await expect(trafficBounds.width).toBe(satelliteBounds.width);
    const scroller = /** @type {HTMLElement} */ (
      satellitesCard.querySelector('.table-wrap')
    );
    await expect(scroller.scrollWidth).toBeLessThanOrEqual(
      scroller.clientWidth
    );
    const traffic = within(trafficCard);
    // In and Out per range, as the same bar the other meters use.
    await expect(
      trafficCard.querySelectorAll('.meter > progress')
    ).toHaveLength(startup ? 2 : 4);
    if (startup) {
      await expect(traffic.getByText('Since startup')).toBeVisible();
      await expect(traffic.queryByText('Last day')).toBeNull();
      await expect(
        traffic.getAllByRole('button', { name: /calls by operation/i })
      ).toHaveLength(1);
      await expect(trafficCard.querySelector('time')).toBeVisible();
    } else {
      await expect(traffic.getByText('Last hour')).toBeVisible();
      await expect(traffic.getByText('Last day')).toBeVisible();
    }
  },
});

export const OneSatellite = cardLayout(satellites.slice(0, 1), true);
export const ThreeSatellites = cardLayout(satellites, false);
export const EightSatellites = cardLayout(many.slice(0, 8), false);
