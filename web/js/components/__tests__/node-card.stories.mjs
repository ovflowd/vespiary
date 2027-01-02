import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import {
  chatPreference,
  OPEN_KEY,
  saveChatPreference,
} from '../../lib/chat/preferences.mjs';
import { chatCommands, chatMessages, chatOpen } from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { NodeDialog } from '../../pages/nodes.mjs';
import { NodeCapabilities } from '../../pages/nodes/capabilities.mjs';
import { NodeActions } from '../../pages/nodes/node-actions.mjs';
import { reachBadge } from '../../pages/nodes/reach.mjs';
import { NodeInfo } from '../../pages/nodes/versions.mjs';
import { Hosts } from '../../pages/overview.mjs';
import { LineChart } from '../chart.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { Shell } from '../layout.mjs';
import { ListCard } from '../list-card.mjs';
import { NodeCard, NodeReadings } from '../node-card.mjs';
import { Badge } from '../ui/badge.mjs';
import { expectCardPadding } from './card-padding.mjs';
import styles from './node-card.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const GIB = 1024 ** 3;
const LONG_JOB_TITLE =
  'Fix the flaky lock test across concurrent workers and verify that the queue recovers after a restart';
const SAMPLE_TIMES = Array.from({ length: 5 }, (_, i) => Date.now() + i * 1000);
const CPU_SAMPLES = [{ label: 'CPU', values: [23, 18, 74, 35, 23] }];

/**
 * A node as /cluster/status lists it.
 *
 * @param {Record<string, any>} overrides - What differs from the primary
 * @returns {any} The node
 */
const node = overrides => ({
  id: 'n_primary',
  name: 'build-1',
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
    tunnel: { connected: false, version: '0.3.0-rc.3', ops: null },
    stats: { ...node({}).stats, rulesProblem: null, agentUser: false },
    jobs: [
      {
        id: 'j_1',
        state: 'running',
        title: LONG_JOB_TITLE,
        provider: 'codex',
        startedAt: Date.now() - 60_000,
      },
    ],
  }),
  // Never had a tunnel here: it reaches the primary over HTTPS on purpose.
  node({
    id: 'n_https',
    name: 'node-3',
    role: 'satellite',
    leader: false,
    capabilities: ['agents'],
    tunnel: { connected: false, ops: null },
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
    card.querySelector('.chart-figure')
  ).getBoundingClientRect().top;

/** @type {Meta<typeof NodeCard>} */
export default {
  decorators: [story => html`${story()}<${ConfirmHost} />`],
  title: 'Pages/NodeCards',
  component: NodeCard,
  subcomponents: { ListCard, NodeReadings },
  render: () =>
    html`<div class="grid node-grid">
      ${NODES.map(item => {
        const badge = reachBadge(item, 'n_primary');

        return html`<${NodeCard}
          node=${item}
          reload=${() => {}}
          status=${badge ? html`<${Badge} tone=${badge.tone} detail=${badge.detail}>${badge.text}<//>` : null}
        >
          <${LineChart}
            x=${SAMPLE_TIMES}
            series=${CPU_SAMPLES}
            summary="CPU history"
            height=${56}
            spark
          />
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

/** @type {StoryObj<typeof NodeCard>} */
export const PauseAssignments = {
  beforeEach: () => {
    const models = spyOn(api, 'get').mockResolvedValue({ models: [] });
    return () => {
      models.mockRestore();
    };
  },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockResolvedValue({});
    const patch = spyOn(api, 'patch').mockResolvedValue({});
    try {
      const card = within(canvas.getByRole('article', { name: 'node-2' }));
      const more = card.queryByRole('button', { name: 'More' });
      if (more) {
        await userEvent.click(more);
      }
      await userEvent.click(card.getByRole('button', { name: 'Drain node-2' }));
      await expect(post).toHaveBeenCalledExactlyOnceWith(
        '/nodes/n_sat/drain',
        {}
      );
      await userEvent.click(card.getByRole('checkbox', { name: 'Agents' }));
      await expect(patch).toHaveBeenCalledExactlyOnceWith(
        '/nodes/n_sat/capabilities',
        { disable: ['agents'] }
      );
      await expect(canvas.queryByRole('dialog')).toBeNull();
    } finally {
      post.mockRestore();
      patch.mockRestore();
    }
  },
};

/**
 * Open chat after the cards have already measured their charts. The phone
 * uses a sheet and the desktop gives part of the page's width to the dock.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const ReflowWithChat = {
  parameters: { layout: 'fullscreen' },
  decorators: [
    story =>
      html`<div data-motion="reduce">
        <${Shell}>
          <h1>Nodes</h1>
          <h2 class="sr-only">Cluster members</h2>
          ${story()}
        <//>
      </div>`,
  ],
  beforeEach: () => {
    const previousStatus = status.value;
    const savedOpen = chatPreference(OPEN_KEY);
    status.value = /** @type {any} */ ({
      node: { leader: true, name: 'Hive', version: '0.1.2' },
      jobs: {},
      requests: {},
      approvals: {},
      chat: { enabled: true },
    });
    saveChatPreference(OPEN_KEY, 'false');
    chatOpen.value = false;
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/messaging/web/commands') {
        return { commands: [] };
      }
      return { messages: [], readId: 0 };
    });

    return () => {
      get.mockRestore();
      status.value = previousStatus;
      chatOpen.value = false;
      chatCommands.value = null;
      chatMessages.value = [];
      if (savedOpen === null) {
        localStorage.removeItem(`${OPEN_KEY}.person_story`);
      } else {
        saveChatPreference(OPEN_KEY, savedOpen);
      }
    };
  },
  play: async ({ canvas }) => {
    const page = canvas.getByRole('main');
    const card = canvas.getByRole('article', { name: 'node-2' });
    const closedWidth = page.clientWidth;
    await waitFor(() => expect(card.querySelector('.uplot')).not.toBeNull());

    await userEvent.click(canvas.getByRole('button', { name: 'Chat' }));
    await canvas.findByRole('textbox');
    await waitFor(async () => {
      if (matchMedia('(width <= 960px)').matches) {
        await expect(page.clientWidth).toBe(closedWidth);
      } else {
        await expect(page.clientWidth).toBeLessThan(closedWidth);
      }

      await expect(page.scrollWidth).toBeLessThanOrEqual(page.clientWidth);
      for (const nodeCard of page.querySelectorAll('.node-card')) {
        await expect(nodeCard.scrollWidth).toBeLessThanOrEqual(
          nodeCard.clientWidth
        );
      }
      const title = card.querySelector('.active-job a.truncate');
      await expect(title).toHaveTextContent(LONG_JOB_TITLE);
      await expect(title?.scrollWidth).toBeGreaterThan(title?.clientWidth ?? 0);
    });
  },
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
      const settings = scope.getByRole('button', { name: /^Models on / });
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
      name: 'build-1',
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
      canvas.getByRole('button', { name: 'Update build-1 (3 available)' })
    ).toBeVisible();
    const satellite = within(canvas.getByRole('article', { name: 'node-2' }));
    const more = satellite.queryByRole('button', { name: 'More' });
    if (more) {
      await userEvent.click(more);
      // The card says which node it is, so the entries do not repeat it.
      const menu = satellite.getByRole('group', { name: 'More' });
      await expect(menu.textContent).not.toContain('node-2');
      await expect(
        within(menu).getByRole('button', { name: 'Tunnel of node-2' })
      ).toHaveTextContent(/^Tunnel$/);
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
    const remove = satellite.getByRole('button', { name: 'Remove node-2' });
    await expect(remove).toBeVisible();
    await expect(remove).toHaveClass('danger');
    await expect(remove.textContent).toBe('');
    const { width, height } = remove.getBoundingClientRect();
    await expect(width).toBe(height);
    await expect(height).toBeGreaterThanOrEqual(32);
    await expect(
      canvas.getAllByRole('link', { name: 'Runner pools' })
    ).not.toHaveLength(0);

    if (more) {
      await userEvent.click(more);
    }
    // One badge says it: the node is not also "Online".
    await expect(satellite.getByText('Tunnel down')).toBeVisible();
    await expect(satellite.queryByText('Online')).toBeNull();
    const https = within(canvas.getByRole('article', { name: 'node-3' }));
    await expect(https.getByText('Online')).toBeVisible();
    await expect(https.queryByText('Tunnel down')).toBeNull();
    await expect(https.getByText('No tunnel')).not.toHaveClass('warn');

    const [first, second] = /** @type {HTMLElement[]} */ ([
      ...canvasElement.querySelectorAll('.node-card'),
    ]);
    for (const card of [first, second]) {
      const actions = card.querySelector('.card-actions');
      await expect(actions).toContainElement(
        within(card).getByRole('button', { name: /^Models on / })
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
export const RemoveNode = {
  beforeEach: () => {
    const remove = spyOn(api, 'del').mockResolvedValue(undefined);
    return () => remove.mockRestore();
  },
  play: async ({ canvas }) => {
    const remove = canvas.getByRole('button', { name: 'Remove node-2' });
    await expect(remove).toHaveAttribute('aria-haspopup', 'dialog');
    await userEvent.hover(remove);
    await waitFor(() =>
      expect(canvas.getByRole('tooltip')).toHaveTextContent(/^Remove node-2$/)
    );
    await userEvent.click(remove);
    const modal = await canvas.findByRole('alertdialog', {
      name: 'Remove node-2?',
    });
    const dialog = within(modal);
    await expect(modal).toHaveTextContent(
      /Its token stops working, so it needs a new one from Add node/
    );
    const confirm = dialog.getByRole('button', { name: 'Remove node' });
    await expect(confirm).toBeDisabled();
    await expect(api.del).not.toHaveBeenCalled();
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'Type node-2 to confirm' }),
      'node-2'
    );
    await userEvent.click(confirm);
    await expect(api.del).toHaveBeenCalledExactlyOnceWith('/nodes/n_sat');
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
    // The jobs are listed beside the hosts, so a host only counts them.
    await expect(canvas.getByText('13 of 12 running')).toBeVisible();
    await expect(
      canvas.queryByRole('list', { name: 'Jobs on build-1' })
    ).toBeNull();
  },
};

/**
 * Removing a satellite ends its token; a member has none and comes back.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const RemovalConsequences = {
  render: () =>
    html`<div class="grid node-grid">
      ${['satellite', 'member'].map(
        role =>
          html`<section aria-label=${role}>
            <${NodeActions}
              node=${node({ id: `n_${role}`, name: role, role, leader: false })}
              selfId="n_primary"
              updates=${0}
              open=${() => {}}
              reload=${async () => {}}
            />
          </section>`
      )}
    </div>`,
  play: async ({ canvas }) => {
    for (const [role, consequence] of [
      ['satellite', /needs a new one from Add node to come back/],
      ['member', /registers itself again the next time it starts/],
    ]) {
      const actions = within(
        canvas.getByRole('region', { name: String(role) })
      );
      await userEvent.click(
        actions.getByRole('button', { name: `Remove ${role}` })
      );
      const dialog = await canvas.findByRole('alertdialog', {
        name: `Remove ${role}?`,
      });
      await expect(dialog).toHaveTextContent(consequence);
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Cancel' })
      );
      await waitFor(() =>
        expect(canvas.queryByRole('dialog')).not.toBeInTheDocument()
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
    const online = canvas.getByText('Online');
    const tunnel = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.kv .badge')
    );
    await expect(tunnel).toHaveTextContent(/^Connected· round trip 130 ms/);
    await expect(getComputedStyle(tunnel).fontSize).toBe(
      getComputedStyle(online).fontSize
    );
  },
};

/**
 * The details of a node say what its tunnel does, which no header above them
 * does.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const DetailsWithoutTunnel = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ nodes: [] });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${NodeDialog}
      dialog=${{ kind: 'info', node: NODES[1] }}
      selfId="n_primary"
      onClose=${() => {}}
      reload=${async () => {}}
    />`,
  play: async ({ canvas }) => {
    const dialog = within(canvas.getByRole('dialog', { name: 'node-2' }));
    await expect(dialog.getByText('Tunnel')).toBeVisible();
    await expect(dialog.getByText('Down')).toHaveClass('warn');
  },
};

/**
 * The details of a node. Its long versions fit the dialog.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const Details = {
  beforeEach: () => {
    const items = ['Claude Code', 'git', 'Node.js'].map(label => ({
      id: label,
      label,
      kind: 'system',
      source: 'apt',
      state: 'outdated',
      installed: '1:2.43.0-1ubuntu7.3',
      latest: '1:2.43.0-1ubuntu7.3+esm1',
      applicable: false,
      command: `sudo apt-get install --only-upgrade ${label.toLowerCase()}`,
      note: null,
      restartPending: false,
      advisories: [],
    }));
    const get = spyOn(api, 'get').mockResolvedValue({
      nodes: [
        {
          id: 'n_primary',
          name: 'build-1',
          report: { items, last: null, checkedAt: Date.now() },
        },
      ],
    });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${NodeDialog}
      dialog=${{ kind: 'info', node: node({ address: null }) }}
      selfId="n_primary"
      onClose=${() => {}}
      reload=${async () => {}}
    />`,
  play: async ({ canvas }) => {
    const dialog = canvas.getByRole('dialog', { name: /build-1/ });
    const last = await within(dialog).findByText('Node.js');
    await expect(last).toBeVisible();
    await expect(within(dialog).getByText('4, set on this node')).toBeVisible();
    await expect(within(dialog).queryByText('Address')).toBeNull();
    const boxes = [dialog, ...dialog.querySelectorAll('*')].filter(box =>
      /auto|scroll/.test(getComputedStyle(box).overflowX)
    );
    for (const box of boxes) {
      await expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
    }
  },
};

/**
 * Nodes that cannot open the primary: the primary holds an SSH connection to
 * them. The card says whether that is down, or only the node is.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const OverSsh = {
  render: () => {
    const base = {
      role: 'satellite',
      leader: false,
      address: 'ssh://me@203.0.113.7',
      stats: { ...node({}).stats, rulesProblem: null },
    };
    const forward = {
      target: 'me@203.0.113.7',
      state: 'connected',
      since: Date.now() - 3_600_000,
      error: null,
    };
    const down = { state: 'down', since: null, version: '0.4.0' };

    return html`<div class="grid node-grid">
      ${[
        node({
          ...base,
          id: 'n_up',
          name: 'gpu-box',
          tunnel: { state: 'connected', since: Date.now(), latencyMs: 31 },
          forward,
        }),
        node({
          ...base,
          id: 'n_cut',
          name: 'cloud-1',
          health: 'stale',
          lastSeenAt: Date.now() - 12 * 60_000,
          tunnel: down,
          forward: {
            ...forward,
            state: 'down',
            error:
              "The machine refused Vespiary's key. Its line is missing in the authorized_keys file of ubuntu, or sshd does not let ubuntu sign in with a key. If this worked before, add the machine again over SSH.",
          },
        }),
        node({
          ...base,
          id: 'n_stopped',
          name: 'cloud-2',
          health: 'stale',
          lastSeenAt: Date.now() - 12 * 60_000,
          tunnel: down,
          forward,
        }),
      ].map(item => html`<${NodeCard} key=${item.id} node=${item} />`)}
    </div>`;
  },
  play: async ({ canvas }) => {
    const cut = within(canvas.getByRole('article', { name: 'cloud-1' }));
    await expect(cut.getByText('SSH connection down')).toHaveTextContent(
      /refused Vespiary's key/
    );
    const stopped = within(canvas.getByRole('article', { name: 'cloud-2' }));
    await expect(stopped.getByText('Down')).toHaveTextContent(
      /the problem is on the machine/
    );
  },
};

/**
 * Same version on every node: only the one that runs other code has the badge,
 * not the one that does not say.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const OtherBuild = {
  render: () =>
    html`<div class="grid node-grid">
      ${[
        node({ build: '41ed5e8a7517', sameBuild: true }),
        node({
          id: 'n_drifted',
          name: 'drifted',
          role: 'satellite',
          leader: false,
          build: '0123456789ab',
          sameBuild: false,
        }),
        node({
          id: 'n_older',
          name: 'older',
          role: 'satellite',
          leader: false,
          build: null,
          sameBuild: null,
        }),
      ].map(item => html`<${NodeCard} key=${item.id} node=${item} />`)}
    </div>`,
  play: async ({ canvas }) => {
    const badge = canvas.getByText('Other build');
    await expect(
      canvas.getByRole('article', { name: 'drifted' })
    ).toContainElement(badge);
    await expect(badge).toHaveTextContent(
      'Runs different code from this node, even if the version is the same.'
    );
  },
};

/**
 * @param {Record<string, unknown>} stats - What a satellite reports
 * @returns {any} The satellite's row.
 */
const satellite = stats => {
  const base = node({ role: 'satellite', leader: false });

  return { ...base, stats: { ...base.stats, ...stats } };
};

/**
 * Whose rules a satellite's jobs follow: the primary's, only its checks and
 * hooks on an older version, or none it could apply, and then it takes no
 * jobs.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const Rules = {
  render: () =>
    html`<div class="grid node-grid">
      ${[
        {
          ...satellite({ rulesProblem: null, agentUser: true }),
          id: 'n_follows',
          name: 'follows',
        },
        {
          ...satellite({
            rulesProblem:
              'security.gate: invalid pattern "(rm" (Unterminated group)',
            agentUser: false,
          }),
          id: 'n_cannot',
          name: 'cannot',
        },
        {
          ...satellite({
            rulesProblem: 'This version cannot read them. Update the node.',
            agentUser: true,
          }),
          id: 'n_unreadable',
          name: 'unreadable',
        },
        { ...satellite({}), id: 'n_older', name: 'older' },
      ].map(item => html`<${NodeCard} key=${item.id} node=${item} />`)}
    </div>`,
  play: async ({ canvas }) => {
    const follows = within(canvas.getByRole('article', { name: 'follows' }));
    await expect(
      follows.getByText('Rules').nextElementSibling
    ).toHaveTextContent('From the primary');
    await expect(follows.queryByText('Agent user')).not.toBeInTheDocument();
    const cannot = within(canvas.getByRole('article', { name: 'cannot' }));
    await expect(cannot.getByRole('alert')).toHaveTextContent(
      /^Takes no jobs: it cannot apply the primary's rules\. security\.gate/
    );
    await expect(
      cannot.getByText('Agent user').nextElementSibling
    ).toHaveTextContent('None, so no Git hooks');
    await expect(
      canvas.getByText('Checks and Git hooks only')
    ).toHaveAccessibleDescription(/Update the node\.$/);
  },
};

/**
 * On its own dashboard, a satellite says what its primary sets, which is not
 * always what holds there.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const RulesOnTheNode = {
  args: {
    node: {
      ...satellite({ rulesProblem: null }),
      primaryRules: {
        security: {
          gate: {
            enabled: true,
            extraAsk: [],
            extraDeny: ['terraform destroy', 'kubectl delete'],
          },
        },
        messaging: { approvals: { timeoutSec: 600 } },
        swarm: { jobTimeoutMin: 30 },
      },
    },
  },
  render: args => html`<${NodeCard} ...${args} />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('From the primary')
    ).toHaveAccessibleDescription(
      "The primary sets: jobs stop after 30 minutes, approvals expire after 10 minutes, command gate on, 2 extra gate patterns. Where this node's own settings are stricter, they hold."
    );
  },
};

/**
 * Its own dashboard also says when the first rules did not apply. The primary
 * did send some, so nothing tells you to update it.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const RulesProblemOnTheNode = {
  args: {
    node: {
      ...satellite({
        rulesProblem: 'This version cannot read them. Update the node.',
      }),
      primaryRules: null,
    },
  },
  render: args => html`<${NodeCard} ...${args} />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      "Takes no jobs: it cannot apply the primary's rules. This version cannot read them. Update the node."
    );
    await expect(
      canvas.getByText('Rules').nextElementSibling
    ).toHaveTextContent('Not applied');
  },
};

/**
 * The Info dialog has the build id under the version.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const BuildInfo = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ nodes: [] });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${NodeInfo}
      node=${node({
        build: '0123456789ab',
        sameBuild: false,
        tunnel: { state: 'down', since: null, version: '0.4.0' },
        forward: {
          target: 'me@203.0.113.7',
          state: 'down',
          since: Date.now() - 12 * 60_000,
          error: 'The machine does not answer the primary.',
        },
      })}
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Build').nextElementSibling
    ).toHaveTextContent('0123456789ab');
    await expect(
      canvas.getByText('Tunnel').nextElementSibling
    ).toHaveTextContent(/^SSH connection down/);
  },
};

const drained = [
  node({
    id: 'n_idle',
    name: 'node-4',
    role: 'satellite',
    leader: false,
    draining: true,
    jobCapacity: { limit: 0, source: 'settings', settings: 0, runnerSlots: 0 },
  }),
  node({
    id: 'n_busy',
    name: 'node-5',
    role: 'satellite',
    leader: false,
    draining: true,
    jobs: [
      {
        id: 'j_2',
        state: 'running',
        title: 'Update the setup guide',
        provider: 'codex',
        startedAt: Date.now() - 60_000,
      },
    ],
  }),
];

/**
 * A drained node is draining only while jobs still run on it.
 *
 * @type {StoryObj<typeof NodeCard>}
 */
export const Drained = {
  render: () =>
    html`<div class="grid node-grid">
      ${drained.map(
        item =>
          html`<${NodeCard} node=${item} reload=${() => {}}>
            <${NodeActions}
              node=${item}
              selfId="n_primary"
              updates=${0}
              open=${() => {}}
              reload=${async () => {}}
            />
          <//>`
      )}
    </div>`,
  play: async ({ canvas }) => {
    for (const [name, text, other] of [
      ['node-4', 'Drained', 'Draining'],
      ['node-5', 'Draining', 'Drained'],
    ]) {
      const card = within(canvas.getByRole('article', { name }));
      await expect(card.queryByText(other)).toBeNull();
      const badge = /** @type {HTMLElement} */ (
        card.getByText(text).closest('.badge')
      );
      await userEvent.hover(badge);
      await waitFor(() =>
        expect(canvas.getByRole('tooltip')).toHaveTextContent(
          'Takes no new jobs until you choose Resume'
        )
      );
      await userEvent.unhover(badge);
      // The tooltip names the action as the card does.
      await expect(
        card.getByRole('button', { name: `Resume ${name}` })
      ).toBeInTheDocument();
    }
  },
};
