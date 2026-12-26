import { expect, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { NodeDialog } from '../../pages/nodes.mjs';
import {
  Calls,
  ReasonBadge,
  TunnelBadge,
  TunnelDetails,
} from '../tunnel-status.mjs';
import { Card } from '../ui/card.mjs';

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

/** The primary's SSH connection to a machine that cannot open it. */
const FORWARD = {
  target: 'me@203.0.113.7',
  state: 'connected',
  since: NOW - 3 * 3_600_000,
  error: null,
};

const FORWARD_DOWN = {
  ...FORWARD,
  state: 'down',
  since: NOW - 12 * 60_000,
  error:
    'The machine does not answer the primary (Connection timed out). Is it on, and can the primary open this address? If the address changed, add the machine again over SSH.',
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
    const badge = /** @type {HTMLElement} */ (
      canvas.getByText('Connected').closest('.badge')
    );
    await expect(badge).toHaveTextContent(/^Connected· round trip 23 ms, Up/);
    await userEvent.hover(badge);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/the last ping's round trip/);
  },
};

/**
 * Every state a node card shows. Down warns only for a tunnel the primary
 * saw since it started on a node that is not asleep: one never seen may poll
 * over HTTPS on purpose, and an asleep node only shares files. Each says so
 * in its own words, not by its colour alone.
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

    await expect(canvas.getAllByText('Connected')).toHaveLength(2);
    await expect(canvas.getByText('Reconnecting')).toHaveClass('warn');
    await expect(canvas.getByText('Down')).toHaveClass('warn');
    await expect(canvas.getByText('No tunnel')).not.toHaveClass('warn');
    await expect(canvas.getByText('Asleep')).not.toHaveClass('warn');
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
    await expect(canvas.getByText('Missed pong')).toBeVisible();
    await expect(
      canvas.getByRole('rowheader', { name: /^POST \/cluster\/lease/ })
    ).toBeVisible();
    // No word breaks in the middle.
    for (const call of canvasElement.querySelectorAll('tbody code')) {
      await expect(call.getClientRects()).toHaveLength(1);
    }
  },
};

/**
 * A node that cannot open the primary goes through the primary's SSH
 * connection. The badge says when that is why the tunnel is down, or that the
 * problem is on the machine. A machine that may sleep is no warning, nor is a
 * node that reports to the primary without a tunnel here.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const OverSsh = {
  render: () => {
    const down = {
      state: 'down',
      since: null,
      version: '0.4.0',
      latencyMs: null,
    };

    return html`<div class="row wrap">
      <${TunnelBadge}
        tunnel=${{ state: 'connected', since: NOW - 60_000, latencyMs: 31 }}
        forward=${FORWARD}
      />
      <${TunnelBadge}
        tunnel=${{ ...down, state: 'reconnecting' }}
        forward=${FORWARD_DOWN}
      />
      <${TunnelBadge} tunnel=${down} health="stale" forward=${FORWARD} />
      <${TunnelBadge}
        tunnel=${{ ...down, version: null }}
        forward=${{ ...FORWARD, state: 'connecting', since: null }}
      />
      <${TunnelBadge} tunnel=${down} health="asleep" forward=${FORWARD_DOWN} />
      <${TunnelBadge}
        tunnel=${{ ...down, version: null }}
        health="online"
        forward=${FORWARD}
      />
    </div>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const [cause, asleep] = canvas.getAllByText('SSH connection down');

    await expect(cause).toHaveClass('warn');
    await expect(asleep).not.toHaveClass('warn');
    await expect(cause).toHaveTextContent(/, The machine does not answer/);
    const down = canvas.getByText('Down');

    await expect(down).toHaveClass('warn');
    await expect(down).toHaveTextContent(/the problem is on the machine/);
    const polls = canvas.getByText('No tunnel');

    await expect(polls).not.toHaveClass('warn');
    await expect(polls).toHaveTextContent(/polls over HTTPS/);
    await expect(canvas.getByText('Connecting')).not.toHaveClass('warn');
  },
};

/** @type {StoryObj<typeof TunnelBadge>} */
export const DetailsOverSsh = {
  render: () =>
    html`<${Card} title="Tunnel of gpu-box"
      ><${TunnelDetails}
        view=${{ ...VIEW, remoteAddress: 'ssh://me@203.0.113.7', forward: FORWARD }}
    /><//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByText('SSH connection').nextElementSibling
    ).toHaveTextContent(/^me@203\.0\.113\.7, up since /);
    await expect(canvas.queryByText('Address')).not.toBeInTheDocument();
  },
};

/**
 * Why the SSH connection is down comes first, with what to do about it.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const DetailsWithoutSsh = {
  render: () =>
    html`<${Card} title="Tunnel of gpu-box"
      ><${TunnelDetails}
        view=${{
          ...VIEW,
          state: 'down',
          since: null,
          downSince: NOW - 3 * 3_600_000,
          forward: FORWARD_DOWN,
        }}
    /><//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByText(/^The machine does not answer/, { selector: '.notice' })
    ).toBeVisible();
    await expect(
      canvas.getByText('State').nextElementSibling
    ).toHaveTextContent(/since 12 min/);
    await expect(
      canvas.getByText('SSH connection').nextElementSibling
    ).toHaveTextContent(/^me@203\.0\.113\.7$/);
  },
};

/**
 * The dialog of such a node also has the command that mends the connection.
 *
 * @type {StoryObj<typeof TunnelBadge>}
 */
export const DialogWithoutSsh = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path.startsWith('/cluster/tunnel/sessions')
        ? { sessions: [], nodes: [], total: 0, from: NOW - 86_400_000, to: NOW }
        : {
            ...VIEW,
            state: 'down',
            since: null,
            downSince: NOW - 12 * 60_000,
            forward: FORWARD_DOWN,
          }
    );
    return () => get.mockRestore();
  },
  render: () =>
    html`<${NodeDialog}
      dialog=${{
        kind: 'tunnel',
        node: { id: 'n_gpubox', name: 'gpu-box', forward: FORWARD_DOWN },
      }}
      onClose=${() => {}}
      reload=${async () => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await canvas.findByText(/^The machine does not answer/, {
      selector: '.notice',
    });
    const commands = canvas.queryByRole('button', { name: 'CLI commands' });
    if (!commands) {
      // A phone has no terminal to type them in.
      await expect(matchMedia('(max-width: 600px)').matches).toBe(true);
      return;
    }
    await userEvent.click(commands);
    await expect(
      canvas.getByText('vespiary nodes add --ssh <host>')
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
    await expect(canvas.getByText('Something new')).toHaveTextContent(
      /does not name/
    );
  },
};
