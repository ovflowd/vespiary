import { expect, fn, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { IntegrationDetail } from '../../pages/integrations/catalogue-detail.mjs';
import { Installed } from '../../pages/integrations/installed-tools.mjs';
import { Tags } from '../market-results.mjs';
import {
  MarketBack,
  Marketplace,
  MarketplaceDetail,
  Results,
} from '../marketplace.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const kind = {
  kind: 'codex',
  group: 'agent',
  label: 'OpenAI Codex',
  signIn: true,
  add: 'vespiary accounts add codex --cli-login --login',
};

const connection = {
  group: 'agent',
  kind: 'codex',
  signIn: true,
  removable: true,
  detail: 'OpenAI Codex CLI login',
};
const CONNECTIONS = [
  { ...connection, id: 'work', name: 'Work', status: 'ok' },
  {
    ...connection,
    id: 'team',
    name: 'A shared account with a very long name',
    status: 'failing',
  },
  { ...connection, id: 'old', name: 'Old', status: 'disabled' },
];
const signIn = fn();

/** @type {Meta<typeof Marketplace>} */
export default {
  title: 'Data/Marketplace',
  component: Marketplace,
  subcomponents: { MarketBack, MarketplaceDetail, Results, Tags },
  args: {
    path: '/integrations/catalogue',
    categories: { agent: 'Agents', git: 'Git hosts' },
    items: [
      {
        id: 'codex',
        name: 'OpenAI Codex',
        icon: 'codex',
        category: 'agent',
        description: 'OpenAI’s coding agent',
        tags: ['Agent provider', 'Sign-in'],
        count: 1,
        recent: 0,
        meta: '1 connected',
      },
      {
        id: 'github',
        name: 'GitHub',
        icon: 'github',
        category: 'git',
        description: 'Clone repositories and open pull requests',
        tags: ['Git host'],
        count: 0,
        recent: 0,
        meta: 'Available',
      },
    ],
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const MarketplaceGrid = {};
/** @type {StoryObj<typeof Marketplace>} */
export const Filtered = {
  render: args =>
    html`<${Marketplace}
      ...${args}
      query=${new URLSearchParams('category=git')}
    />`,
};
/** @type {StoryObj<typeof Marketplace>} */
export const Empty = { args: { items: [] } };
/** @type {StoryObj<typeof Marketplace>} */
export const Loading = { args: { items: [], loading: true } };
/** @type {StoryObj<typeof Marketplace>} */
export const SmallScreen = { globals: { viewport: { value: 'small' } } };
/** @type {StoryObj<typeof Marketplace>} */
export const Integration = {
  render: () =>
    html`<div class="stack">
      <${IntegrationDetail}
        kind=${kind}
        connections=${CONNECTIONS}
        reload=${fn()}
        onAdd=${fn()}
        onSignIn=${signIn}
      />
    </div>`,
  play: async ({ canvas, userEvent }) => {
    const rows = canvas
      .getAllByRole('listitem')
      .filter(row => row.closest('.connection-list'));
    await expect(rows).toHaveLength(3);
    for (const row of rows) {
      const name = /** @type {Element} */ (row.querySelector('strong'));
      const badge = /** @type {Element} */ (row.querySelector('.badge'));
      const line = name.getBoundingClientRect();
      const state = badge.getBoundingClientRect();
      await expect(state.top).toBeLessThan(line.bottom);
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    }
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reconnect Work' })
    );
    await expect(signIn).toHaveBeenCalledWith(CONNECTIONS[0]);
    await expect(
      canvas.getByRole('button', { name: 'Disconnect Work' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const ProviderHistory = {
  beforeEach: () => {
    const entry = { actor: 'owner', at: Date.now(), action: 'account.update' };
    const get = spyOn(api, 'get').mockResolvedValue({
      entries: [
        { ...entry, target: 'acc_work', data: { label: 'Work' } },
        {
          ...entry,
          action: 'account.create',
          target: 'acc_gone',
          data: { provider: 'codex' },
        },
        { ...entry, target: 'acc_claude', data: { label: 'Other' } },
      ],
      next: null,
    });
    const previous = location.value;
    location.value = { ...previous, query: new URLSearchParams('tab=history') };
    return () => {
      get.mockRestore();
      location.value = previous;
    };
  },
  render: () =>
    html`<${IntegrationDetail}
      kind=${kind}
      connections=${[{ ...CONNECTIONS[0], id: 'agent:acc_work', ref: 'acc_work' }]}
      reload=${fn()}
      onAdd=${fn()}
      onSignIn=${signIn}
    />`,
  play: async ({ canvas }) => {
    await canvas.findByText('update acc_work');
    await expect(canvas.getByText('create acc_gone')).toBeVisible();
    await expect(canvas.queryByText('update acc_claude')).toBeNull();
  },
};

const installed = {
  nodes: [
    {
      node: { id: 'local', name: 'Local' },
      pulls: [],
      runtimes: [
        {
          runtime: 'ollama',
          models: [{ name: 'qwen3:8b' }, { name: 'gemma3:4b' }],
        },
      ],
    },
  ],
  pins: [],
  items: [],
  list: { loading: false, error: null },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledCards = {
  render: () => html`<${Installed} ...${installed} />`,
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('checkbox')).not.toBeInTheDocument();
    await expect(
      canvas.getByRole('button', { name: 'Select Models' })
    ).toBeVisible();
  },
};

/** @param {string} name - Skill
 * @param {string} version - Published version
 * @param {any} [entry] - Installation */
const pin = (name, version, entry) => ({
  id: `${name}-${version}`,
  name,
  version,
  entry,
  hub: 'docs',
  category: 'skills',
  tags: [],
});

/** A prerelease of the installed version is no update of it.
 * @type {StoryObj<typeof Marketplace>} */
export const InstalledUpdates = {
  render: () => {
    const entry = { approved: true };
    return html`<${Installed}
      ...${installed}
      nodes=${[]}
      pins=${[pin('guide', '1.0.0', entry), pin('guide', '1.0.0-rc.1'), pin('review', '1.9.0', entry), pin('review', '1.10.0')]}
    />`;
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('link', { name: /review/ })
    ).toHaveTextContent('Update available');
    await expect(
      canvas.getByRole('link', { name: /guide/ })
    ).not.toHaveTextContent('Update available');
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledSelection = {
  ...InstalledCards,
  play: async ({ canvas, userEvent }) => {
    const card = canvas.getByRole('link', { name: /qwen3:8b/ });
    const before = card.getBoundingClientRect();
    const select = canvas.getByRole('button', { name: 'Select Models' });
    await userEvent.click(select);
    await expect(canvas.getByRole('status')).toHaveTextContent('0 selected');
    const checkbox = canvas.getByRole('checkbox', {
      name: 'Select qwen3:8b (Local · Ollama)',
    });
    const bounds = card.getBoundingClientRect();
    const check = checkbox.getBoundingClientRect();
    await expect(bounds.x).toBe(before.x);
    await expect(bounds.width).toBe(before.width);
    await expect(check.left).toBeGreaterThan(bounds.left);
    await expect(check.top).toBeGreaterThan(bounds.top);
    await expect(check.right).toBeLessThan(bounds.right);
    await expect(check.bottom).toBeLessThan(bounds.bottom);
    await expect(canvas.getByRole('button', { name: 'Export' })).toBeDisabled();
    await userEvent.click(checkbox);
    await expect(canvas.getByRole('status')).toHaveTextContent('1 selected');
    await userEvent.click(canvas.getByRole('button', { name: 'Select all' }));
    await expect(canvas.getByRole('status')).toHaveTextContent('2 selected');
    await expect(canvas.getByRole('button', { name: 'Export' })).toBeEnabled();
    await userEvent.click(select);
    await expect(canvas.queryByRole('checkbox')).not.toBeInTheDocument();
    await userEvent.click(select);
    await expect(canvas.getByRole('status')).toHaveTextContent('0 selected');
    await userEvent.click(canvas.getByRole('button', { name: 'Select all' }));
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledEmpty = {
  render: () => html`<${Installed} ...${installed} nodes=${[]} />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('link', { name: 'Browse Marketplace' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Connect a git host' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: /Select/ })
    ).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledNodeOffline = {
  render: () =>
    html`<${Installed}
      ...${installed}
      nodes=${[{ node: { id: 'mac', name: 'Mac' }, error: 'Node is offline', pulls: [], runtimes: [] }]}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Mac (mac) · Node is offline')).toBeVisible();
    await expect(canvas.queryByText('Nothing installed yet')).toBeNull();
    await expect(canvas.queryByText(/or local models yet/)).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Connect a git host' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledFilteredEmpty = {
  beforeEach: () => {
    const previous = location.value;
    location.value = {
      path: '/integrations/installed',
      query: new URLSearchParams('category=git&status=failing'),
    };
    return () => {
      location.value = previous;
    };
  },
  render: () => html`<${Installed} ...${installed} />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Connect' })).toHaveAttribute(
      'href',
      '#/integrations/marketplace?category=git'
    );
    await expect(
      canvas.getByRole('link', { name: 'Clear filters' })
    ).toHaveAttribute('href', '#/integrations/installed');
    await expect(
      canvas.queryByRole('button', { name: /Connect/ })
    ).not.toBeInTheDocument();
  },
};
