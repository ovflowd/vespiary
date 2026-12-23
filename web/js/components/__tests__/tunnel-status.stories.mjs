import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  Calls,
  ReasonBadge,
  TunnelBadge,
  TunnelDetails,
} from '../tunnel-status.mjs';
import { Card } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const NOW = Date.now();

/** What GET /nodes/:id/tunnel answers for a satellite that dropped twice. */
const VIEW = {
  nodeId: 'n_gpubox',
  state: 'connected',
  since: NOW - 3 * 3_600_000,
  downSince: null,
  remoteAddress: '203.0.113.7',
  version: '0.4.0',
  ops: ['janitor.report', 'janitor.run', 'ci.observe'],
  heartbeat: { pingMs: 15_000, lastPongAt: NOW - 4000, ageMs: 4000 },
  inFlight: { calls: 1, requests: 0 },
  timings: { pingMs: 15_000, graceMs: 60_000, callTimeoutMs: 15_000 },
  trackedSince: NOW - 26 * 3_600_000,
  connects: 3,
  reconnects: 2,
  disconnects: [
    {
      at: NOW - 3 * 3_600_000 - 5000,
      reason: 'missed-pong',
      code: 1006,
      upMs: 20 * 3_600_000,
    },
    { at: NOW - 23 * 3_600_000, reason: 'closed', code: 1000, upMs: 90_000 },
  ],
  latency: { lastMs: 23, avgMs: 21, p95Ms: 38, samples: 40 },
  traffic: {
    messagesIn: 6120,
    messagesOut: 5980,
    bytesIn: 12_582_912,
    bytesOut: 4_194_304,
  },
  calls: {
    health: { total: 112, failed: 0, timedOut: 1 },
    'files.read': { total: 40, failed: 2, timedOut: 0 },
  },
  requests: {
    'POST /cluster/heartbeat': { total: 5800, failed: 0, timedOut: 0 },
    'POST /cluster/lease': { total: 310, failed: 3, timedOut: 0 },
  },
};

/** @type {Meta<typeof TunnelBadge>} */
export default {
  title: 'Data/TunnelStatus',
  component: TunnelBadge,
  subcomponents: { Calls, ReasonBadge, TunnelDetails },
  args: {
    tunnel: { state: 'connected', since: NOW - 60_000, latencyMs: 23 },
    health: 'online',
  },
};

/** @type {StoryObj<typeof TunnelBadge>} */
export const Connected = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByRole('button', {
      name: /Connected · round trip 23 ms/,
    });
    const tip = /** @type {HTMLElement} */ (
      document.getElementById(badge.getAttribute('aria-describedby') ?? '')
    );

    await expect(tip).toHaveTextContent(
      /Latency is the last ping's round trip/
    );
    await userEvent.tab();
    await expect(badge).toHaveFocus();
    await waitFor(() => expect(tip).toBeVisible());
  },
};

/**
 * Every state a node card shows. Down warns only for a tunnel the primary
 * saw since it started on a node that is not asleep: one never seen may poll
 * over HTTPS on purpose, and an asleep node only shares files.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const States = {
  render: () =>
    html`<div class="row">
      <${TunnelBadge}
        tunnel=${{ state: 'connected', since: NOW - 60_000, latencyMs: 23 }}
        health="online"
      />
      <${TunnelBadge}
        tunnel=${{ state: 'connected', since: NOW - 1000, latencyMs: null }}
        health="online"
      />
      <${TunnelBadge}
        tunnel=${{ state: 'reconnecting', since: null, latencyMs: null }}
        health="online"
      />
      <${TunnelBadge}
        tunnel=${{ state: 'down', since: null, version: '0.4.0', latencyMs: null }}
        health="stale"
      />
      <${TunnelBadge}
        tunnel=${{ state: 'down', since: null, version: null, latencyMs: null }}
        health="online"
      />
      <${TunnelBadge}
        tunnel=${{ connected: false, since: null }}
        health="asleep"
      />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByRole('button', { name: /^Connected$/ })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /Reconnecting/ })
    ).toBeVisible();

    const down = canvas.getAllByRole('button', { name: 'Down' });

    await expect(down).toHaveLength(3);
    await expect(down[0]).toHaveClass('warn');
    await expect(down[1]).not.toHaveClass('warn');
    await expect(down[2]).not.toHaveClass('warn');
  },
};

/**
 * The Tunnel dialog of a satellite: its facts, why it dropped, and its calls
 * both ways.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const Details = {
  render: () =>
    html`<${Card} title="Tunnel of gpu-box"
      ><${TunnelDetails} view=${VIEW}
    /><//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(canvas.getByText('203.0.113.7')).toBeVisible();
    await expect(
      canvas.getByText('23 ms · avg 21 ms · p95 38 ms')
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /Missed pong/ })
    ).toBeVisible();
    await expect(
      canvas.getByRole('cell', { name: /^POST \/cluster\/lease/ })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof TunnelBadge>} */
export const DetailsOfANewTunnel = {
  render: () =>
    html`<${Card} title="Tunnel of laptop"
      ><${TunnelDetails}
        view=${{
          ...VIEW,
          state: 'down',
          since: null,
          downSince: NOW - 120_000,
          ops: null,
          heartbeat: { pingMs: 15_000, lastPongAt: null, ageMs: null },
          inFlight: { calls: 0, requests: 0 },
          connects: 0,
          reconnects: 0,
          disconnects: [],
          latency: { lastMs: null, avgMs: null, p95Ms: null, samples: 0 },
          traffic: { messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 },
          calls: {},
          requests: {},
        }}
    /><//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByText('No disconnects since it started.')
    ).toBeVisible();
    await expect(canvas.getByText('No calls since it started.')).toBeVisible();
    await expect(canvas.getByText('none (an older node)')).toBeVisible();
  },
};

/**
 * A satellite the primary has not seen since it started: no version, so its
 * ops are unknown rather than an older node's.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const DetailsOfAnUnseenNode = {
  render: () =>
    html`<${Card} title="Tunnel of laptop"
      ><${TunnelDetails}
        view=${{
          ...VIEW,
          state: 'down',
          since: null,
          downSince: null,
          remoteAddress: null,
          version: null,
          ops: null,
          heartbeat: { pingMs: 15_000, lastPongAt: null, ageMs: null },
          inFlight: { calls: 0, requests: 0 },
          connects: 0,
          reconnects: 0,
          disconnects: [],
          latency: { lastMs: null, avgMs: null, p95Ms: null, samples: 0 },
          traffic: { messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 },
          calls: {},
          requests: {},
        }}
    /><//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByText(/not seen since the primary started/)
    ).toBeVisible();
    await expect(canvas.queryByText(/an older node/)).toBeNull();
  },
};

/**
 * Every reason a disconnect can have, each with what it means in its
 * tooltip; a code the dashboard does not name still reads.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const Reasons = {
  render: () =>
    html`<div class="row">
      ${[
        'closed',
        'going-away',
        'stopped',
        'shutdown',
        'replaced',
        'dropped',
        'missed-pong',
        'silence',
        'revoked',
        'bad-frame',
        'something-new',
      ].map(reason => html`<${ReasonBadge} reason=${reason} />`)}
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badge = canvas.getByRole('button', { name: 'Something new' });
    const tip = /** @type {HTMLElement} */ (
      document.getElementById(badge.getAttribute('aria-describedby') ?? '')
    );

    await expect(tip).toHaveTextContent(/does not name/);
  },
};
