import { expect, fn, spyOn, within, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { IntegrationDetail } from '../../pages/integrations/catalogue-detail.mjs';
import {
  Installed,
  installedAgents,
} from '../../pages/integrations/installed-tools.mjs';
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
    const mark = canvas.getByRole('button', { name: 'Built into Vespiary' });
    await expect(mark.closest('h2')).toHaveTextContent('OpenAI Codex');
    await expect(mark.closest('header')?.querySelector('.badge')).toBeNull();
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
    const name = 'More actions for Work';
    const more = canvas.getByRole('button', { name });
    await userEvent.click(more);
    const menu = within(canvas.getByRole('group', { name }));
    await userEvent.click(menu.getByRole('button', { name: 'Reconnect' }));
    await expect(signIn).toHaveBeenCalledWith(CONNECTIONS[0]);
    await userEvent.click(more);
    await expect(
      menu.getByRole('button', { name: 'Disconnect' })
    ).toBeVisible();
  },
};

const WORK = `ac_${'1'.repeat(22)}`;
const GONE = `ac_${'2'.repeat(22)}`;
const OTHER = `ac_${'3'.repeat(22)}`;
const NODE = `n_${'1'.repeat(22)}`;

/**
 * The history names accounts and nodes, also one that is gone, and never shows
 * an id or an empty change.
 *
 * @type {StoryObj<typeof Marketplace>}
 */
export const ProviderHistory = {
  beforeEach: () => {
    const entry = { actor: 'owner', at: Date.now(), action: 'account.update' };
    const get = spyOn(api, 'get').mockResolvedValue({
      entries: [
        { ...entry, target: WORK, data: { enabled: true } },
        {
          ...entry,
          action: 'account.create',
          target: GONE,
          data: { provider: 'codex' },
        },
        {
          ...entry,
          action: 'updates.applied',
          target: `${NODE}:agent:codex`,
          data: { ok: true, from: '0.39.0', to: '0.40.0' },
        },
        { ...entry, target: OTHER, data: { label: 'Other' } },
      ],
      next: null,
      accounts: [{ id: WORK, label: 'Work' }],
      nodes: [{ id: NODE, name: 'mac' }],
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
      connections=${[{ ...CONNECTIONS[0], id: `agent:${WORK}`, ref: WORK }]}
      reload=${fn()}
      onAdd=${fn()}
      onSignIn=${signIn}
    />`,
  play: async ({ canvas, canvasElement }) => {
    const [changed, added, program] = await waitFor(() => {
      const rows = canvas.getAllByRole('row').slice(1);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent(/Updated.*Work\s*By /);
      return rows;
    });
    await expect(changed).toBeVisible();
    await expect(added).toHaveTextContent(/Added.*OpenAI Codex account\s*By /);
    await expect(program).toHaveTextContent(
      /Updated.*OpenAI Codex · 0\.39\.0 → 0\.40\.0\s*By .*mac/
    );
    await expect(canvasElement).not.toHaveTextContent(
      /(?:ac|n)_[0-9a-z]{22}|—/
    );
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
    await expect(canvas.queryByRole('button', { name: /Select/ })).toBeNull();
    const card = canvas.getByRole('link', { name: /qwen3:8b/ });
    await expect(card).toHaveTextContent('Ollama on Local');
    const { paddingLeft, paddingRight } = getComputedStyle(card);
    await expect(paddingLeft).toBe(paddingRight);
  },
};

const HOSTS = ['build-1', 'build-2', 'build-3', 'mac'];

/** @param {string} name - Node
 * @param {number} index - Its place
 * @returns {{ id: string; name: string; report: { items: { id: string; kind: string; label: string; installed: string; latest: string; state: string }[] } }} The index and name.
 */
const report = (name, index) => ({
  id: `n_${index}`,
  name,
  report: {
    items: [
      {
        id: 'agent:claude',
        kind: 'agent',
        label: 'Claude Code',
        installed: name === 'mac' ? '2.1.357' : '2.1.353',
        latest: '2.1.357',
        state: name === 'mac' ? 'current' : 'outdated',
      },
      {
        id: 'agent:codex',
        kind: 'agent',
        label: 'OpenAI Codex',
        installed: '0.40.0',
        latest: '0.40.0',
        state: 'current',
      },
    ],
  },
});

/** @type {(name:string,provider:string,group:string)=>any} */
const account = (name, provider, group) => ({
  id: `${group}:${name}`,
  ref: name,
  name,
  kind: provider,
  group,
  status: 'ok',
  detail: group === 'git' ? 'github.com · CLI sign-in · default' : null,
  users: [],
  usedBy: 0,
  signIn: true,
  removable: true,
  acceptance: { person: 'Owner', at: Date.now() - 4 * 86_400_000 },
});

/**
 * Two programs on four nodes are two cards, apart from the accounts that sign
 * in with them.
 *
 * @type {StoryObj<typeof Marketplace>}
 */
export const InstalledPrograms = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ limits: [] });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${Installed}
      ...${installed}
      nodes=${[]}
      tools=${installedAgents(HOSTS.map(report))}
      items=${[account('Personal', 'claude', 'agent'), account('Work', 'codex', 'agent'), account('ovflowd', 'github', 'git')]}
    />`,
  play: async ({ canvas }) => {
    const headings = canvas
      .getAllByRole('heading', { level: 2 })
      .map(heading => heading.textContent);
    await expect(headings).toEqual([
      'Agent programs',
      'Agent accounts',
      'Git hosts',
      'Not connected yet',
    ]);
    const programs = within(
      canvas.getByRole('region', { name: 'Agent programs' })
    );
    await expect(programs.getAllByRole('link')).toHaveLength(2);
    const claude = programs.getByRole('link', { name: /Claude Code/ });
    await expect(
      within(claude).getByText('build-1, -2, -3: 2.1.353, update to 2.1.357')
    ).toBeVisible();
    await expect(within(claude).getByText('mac: 2.1.357')).toBeVisible();
    const badge = within(claude).getByText('Update available');
    await expect(badge.getClientRects()).toHaveLength(1);
    await expect(claude).toHaveAttribute('href', '#/updates');
    await expect(
      programs.getByRole('link', { name: /OpenAI Codex/ })
    ).not.toHaveTextContent('Update available');
    // No room for a checkbox that is not there.
    const { paddingLeft, paddingRight } = getComputedStyle(claude);
    await expect(paddingLeft).toBe(paddingRight);
  },
};

/** @param {string} name - Skill
 * @param {string} version - Published version
 * @param {any} [entry] - Installation
 * @returns {{ id: string; name: string; version: string; entry: any; hub: string; category: string; tags: never[] }} A marketplace entry fixture with a versioned locator.
 */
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
    const guide = canvas.getByRole('link', { name: /guide/ });
    await expect(guide).not.toHaveTextContent('Update available');
    const name = within(guide).getByText('guide').getBoundingClientRect();
    const version = within(guide).getByText('1.0.0 · Approved');
    await expect(
      version.getBoundingClientRect().top - name.bottom
    ).toBeLessThan(8);
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledEmpty = {
  render: () => html`<${Installed} ...${installed} nodes=${[]} />`,
  play: async ({ canvas }) => {
    const buttons = canvas.getAllByRole('button', { name: /^Connect a/ });
    await expect(buttons).toHaveLength(5);
    for (const button of buttons) {
      const box = button.parentElement?.getBoundingClientRect();
      await expect(box?.height).toBeLessThan(64);
    }
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const InstalledNodeOffline = {
  render: () =>
    html`<${Installed}
      ...${installed}
      nodes=${[
        ['Mac', 'Ollama did not answer'],
        ['build-1', 'build-1 is offline: it has no tunnel to this node'],
        ['build-2', 'build-2 is offline: it has no tunnel to this node'],
      ].map(([name, error]) => ({
        node: { id: name, name },
        error,
        pulls: [],
        runtimes: [],
      }))}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Mac · Ollama did not answer')).toBeVisible();
    await expect(canvas.getByText('build-1, -2 are offline.')).toBeVisible();
    await expect(canvas.queryByText('Nothing installed yet')).toBeNull();
    await expect(canvas.queryByText('Agent accounts')).toBeNull();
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
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText('No matching installations')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    expect(location.value.query.has('category')).toBe(false);
    expect(location.value.query.has('status')).toBe(false);
  },
};
