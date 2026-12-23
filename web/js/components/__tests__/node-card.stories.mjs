import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { NodeCapabilities } from '../../pages/nodes/capabilities.mjs';
import { NodeActions } from '../../pages/nodes/node-actions.mjs';
import { reachBadge } from '../../pages/nodes/reach.mjs';
import { Hosts } from '../../pages/overview.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { NodeCard } from '../node-card.mjs';
import { Badge } from '../ui.mjs';
import { expectCardPadding } from './card-padding.mjs';
import styles from './node-card.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const GIB = 1024 ** 3;

/**
 * A node as /cluster/status lists it.
 *
 * @param {Record<string, any>} overrides - What differs from the primary
 * @returns {any} The node
 */
const node = overrides => ({
  id: 'n_primary',
  name: 'angelthesis',
  role: 'primary',
  leader: true,
  draining: false,
  health: 'ok',
  address: '10.0.0.2',
  version: '0.3.0-rc.3',
  platform: 'linux',
  capabilities: ['agents', 'runners'],
  supported: ['agents', 'runners', 'files'],
  jobCapacity: { limit: 4, source: 'node', node: 4, runnerSlots: 0 },
  labels: [],
  lastSeenAt: Date.now(),
  tunnel: null,
  jobs: [],
  stats: {
    cpu: { pct: 23, cores: 16 },
    memory: { used: 12 * GIB, total: 64 * GIB },
    dataDisk: { mount: '/var/lib/vespiary', used: 410 * GIB, size: 930 * GIB },
    load: [1.2, 1.1, 0.9],
    uptimeSec: 86_400,
  },
  ...overrides,
});

const NODES = [
  node({}),
  node({
    id: 'n_sat',
    name: 'node-2',
    role: 'satellite',
    leader: false,
    capabilities: ['agents'],
    tunnel: { connected: false, ops: null },
    jobs: [
      {
        id: 'j_1',
        state: 'running',
        title: 'Fix the flaky lock test',
        provider: 'codex',
        startedAt: Date.now() - 60_000,
      },
    ],
  }),
];

/**
 * Where a card's CPU chart starts on the page.
 *
 * @param {HTMLElement} card - A node card
 * @returns {number} Its top, in CSS pixels
 */
const chartTop = card =>
  /** @type {HTMLElement} */ (
    card.querySelector('.chart-empty')
  ).getBoundingClientRect().top;

/** @type {Meta<typeof NodeCard>} */
export default {
  decorators: [story => html`${story()}<${ConfirmHost} />`],
  title: 'Pages/NodeCards',
  component: NodeCard,
  render: () =>
    html`<div class="grid node-grid">
      ${NODES.map(item => {
        const badge = reachBadge(item, 'n_primary');

        return html`<${NodeCard}
          node=${item}
          reload=${() => {}}
          status=${badge ? html`<${Badge} tone=${badge.tone} detail=${badge.detail}>${badge.text}<//>` : null}
        >
          <p class="chart-empty muted small">CPU history</p>
          <${NodeCapabilities} node=${item} reload=${async () => {}} />
          <${NodeActions}
            node=${item}
            selfId="n_primary"
            updates=${item.id === 'n_primary' ? 3 : 0}
            open=${() => {}}
            reload=${async () => {}}
          />
        <//>`;
      })}
    </div>`,
};

/**
 * The model picker shares the row with the other node actions.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const ModelSettings = {
  decorators: [story => html`<div class=${styles.viewport}>${story()}</div>`],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const card of canvas.getAllByRole('article')) {
      const scope = within(card);
      const settings = scope.getByRole('button', { name: 'Models' });
      const info = scope.getByRole('button', { name: /^Info on / });
      const actions = /** @type {HTMLElement} */ (
        card.querySelector('.card-actions')
      );
      await expect(settings.getBoundingClientRect().top).toBe(
        info.getBoundingClientRect().top
      );
      await expect(actions.scrollWidth).toBeLessThanOrEqual(
        actions.clientWidth
      );
    }

    const card = canvas.getByRole('article', {
      name: 'angelthesis',
    });
    const badge = within(card).getByText('3');
    await expect(badge).toBeVisible();
    const bounds = badge.getBoundingClientRect();
    await expect(bounds.top).toBeGreaterThanOrEqual(
      within(card)
        .getByRole('group', { name: 'Capabilities' })
        .getBoundingClientRect().bottom
    );
    await expect(bounds.right).toBeLessThanOrEqual(
      card.getBoundingClientRect().right
    );
  },
};

/**
 * Two nodes side by side: their sections line up whatever each holds, the
 * actions are named icon buttons, and an unreachable satellite says why in a
 * badge.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const Grid = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Update angelthesis (3 available)' })
    ).toBeVisible();
    const satellite = within(canvas.getByRole('article', { name: 'node-2' }));
    const more = satellite.queryByRole('button', { name: 'More' });
    if (more) {
      await userEvent.click(more);
    }
    await expect(
      satellite.getByRole('button', { name: 'Drain node-2' })
    ).toBeInTheDocument();
    await expect(
      canvas.getByRole('button', { name: /^Cancel job / })
    ).toBeVisible();
    const files = canvas.getByRole('button', {
      name: 'Housekeeping on node-2',
    });
    await expect(files).toHaveAttribute('aria-disabled', 'true');
    await expect(canvas.getByRole('button', { name: 'Remove' })).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Runner pools' })
    ).toBeInTheDocument();

    if (more) {
      await userEvent.click(more);
    }
    const tunnel = canvas.getByRole('button', { name: 'tunnel down' });
    await userEvent.click(tunnel);
    await waitFor(() =>
      expect(
        canvas
          .getAllByRole('tooltip')
          .some(tip => /is offline/.test(tip.textContent ?? ''))
      ).toBe(true)
    );

    const [first, second] = /** @type {HTMLElement[]} */ ([
      ...canvasElement.querySelectorAll('.node-card'),
    ]);
    for (const card of [first, second]) {
      const actions = card.querySelector('.card-actions');
      await expect(actions).toContainElement(
        within(card).getByRole('button', { name: 'Models' })
      );
      await expectCardPadding(card);
    }
    if (first && second && first.offsetTop === second.offsetTop) {
      await expect(Math.abs(chartTop(first) - chartTop(second))).toBeLessThan(
        1
      );
    }
  },
};

/** @type {StoryObj<typeof NodeCard>} */
export const AtCapacity = {
  render: ({ node: host }) =>
    html`<${Hosts}
      total=${1}
      nodes=${{ data: { nodes: [host] }, loading: false, error: null, reload: async () => {} }}
    />`,
  args: {
    node: node({
      jobCapacity: { limit: 12, source: 'node', node: 12, runnerSlots: 0 },
      jobs: Array.from({ length: 13 }, (_, i) => ({
        id: String(i),
        state: 'running',
        title: `Running job ${i}`,
        provider: 'demo',
      })),
    }),
  },
  play: async ({ canvas }) => {
    const jobs = canvas.getByRole('list', { name: 'Jobs on angelthesis' });
    await expect(jobs.children).toHaveLength(13);
    const hosts = canvas.getByRole('region', { name: 'Hosts' });
    for (
      let element = /** @type {HTMLElement|null} */ (jobs);
      element && element !== hosts;
      element = element.parentElement
    ) {
      await expect(element.scrollHeight).toBeLessThanOrEqual(
        element.clientHeight + 1
      );
    }
  },
};

/** @type {StoryObj<typeof NodeCard>} */
export const ConnectedTunnel = {
  args: {
    node: node({
      role: 'satellite',
      leader: false,
      tunnel: { state: 'connected', since: Date.now(), latencyMs: 130 },
    }),
    reload: () => {},
  },
  render: args => html`<${NodeCard} ...${args} />`,
  play: async ({ canvas, canvasElement }) => {
    const badge = canvas.getByRole('button', {
      name: 'Connected · round trip 130 ms',
    });
    const rows = [...canvasElement.querySelectorAll('.kv > dt, .kv > dd')];
    await expect(rows.length).toBeGreaterThan(2);
    const row = getComputedStyle(rows[0]);
    for (const cell of rows) {
      await expect(getComputedStyle(cell).height).toBe(row.height);
    }
    const style = getComputedStyle(badge);
    await expect(style.fontSize).toBe(row.fontSize);
    await expect(style.lineHeight).toBe(row.lineHeight);
    await expect(style.height).toBe(row.height);
    await expect(style.textDecorationLine).toBe('none');
  },
};
