import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { UpdatesPage } from '../../pages/updates.mjs';
import {
  ComponentsTable,
  CurrentNode,
  NodeUpdatesCard,
} from '../../pages/updates/node-updates.mjs';
import styles from './updates-card.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

/**
 * A component of a node's report.
 *
 * @param {Record<string, any>} fields - What differs from an outdated npm CLI
 * @returns {any} The component
 */
const item = fields => ({
  kind: 'agent',
  state: 'outdated',
  applicable: false,
  command: null,
  note: null,
  source: 'npm',
  restartPending: false,
  advisories: [],
  ...fields,
});

const ITEMS = [
  item({
    id: 'agent:claude',
    label: 'Claude Code',
    installed: '2.1.0',
    latest: '2.1.251',
    applicable: true,
    advisories: Array.from({ length: 3 }, (_, index) => ({
      id: `GHSA-000${index}-aaaa-bbbb`,
      aliases: [],
      severity: index === 0 ? 'high' : 'medium',
      score: null,
      summary: 'A race in the Edit tool lets writes leave the workspace',
      fixed: '2.1.251',
      url: `https://osv.dev/vulnerability/GHSA-000${index}-aaaa-bbbb`,
    })),
  }),
  item({
    id: 'system:git',
    kind: 'system',
    label: 'git',
    source: 'apt',
    installed: '1:2.43.0-1ubuntu7.3',
    latest: '1:2.43.0-1ubuntu7.3+esm1',
    command: 'sudo apt-get install --only-upgrade git',
  }),
  item({
    id: 'system:node',
    kind: 'system',
    label: 'Node.js',
    source: 'nodejs.org',
    installed: '26.13.0',
    latest: '26.15.1',
    command: 'sudo vespiary install system-updates',
  }),
  item({
    id: 'vespiary',
    label: 'Vespiary',
    source: 'GitHub',
    installed: '0.3.0-rc.3',
    latest: '0.3.0-rc.3',
    state: 'current',
    restartPending: true,
  }),
  item({
    id: 'agent:grok',
    label: 'Grok',
    installed: '1.0.112',
    latest: null,
    state: 'unknown',
  }),
];

/**
 * A row of GET /updates.
 *
 * @param {Record<string, any>} fields - What differs from this node with
 * every item above
 * @returns {any} The row
 */
const row = fields => ({
  id: 'n_1',
  name: 'angelthesis',
  self: true,
  role: 'primary',
  request: null,
  report: {
    checkedAt: Date.now() - 6 * MINUTE,
    items: ITEMS,
    last: null,
    advisories: { enabled: true, checkedAt: Date.now(), error: null },
  },
  ...fields,
});

/** @type {Meta<typeof NodeUpdatesCard>} */
export default {
  title: 'Pages/UpdatesCard',
  component: NodeUpdatesCard,
  subcomponents: { CurrentNode },
  args: { node: row({}), reload: async () => {} },
  render: args =>
    html`<div class="stack">
      <${NodeUpdatesCard} ...${args} />
      <${CurrentNode}
        node=${row({
          id: 'n_2',
          name: 'node-2',
          self: false,
          report: { ...row({}).report, items: [] },
        })}
        reload=${args.reload}
      />
    </div>`,
};

/**
 * One header line per node, dense rows with the versions on one line, and
 * a short badge for whatever Vespiary does not update itself. A node with
 * nothing to update is one slim line after it.
 *
 * @type {StoryObj<typeof NodeUpdatesCard>}
 */
export const Compact = {
  args: {
    node: row({
      report: {
        ...row({}).report,
        last: {
          ok: true,
          at: Date.now() - 24 * 60 * MINUTE,
          target: 'agent:claude',
          from: '2.1.352',
          to: '2.1.353',
        },
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getAllByRole('button', { name: /release notes/i })
    ).toHaveLength(4);
    const notice = /** @type {HTMLElement} */ (
      canvas.getByText('Last update done').parentElement
    );
    await expect(notice.innerText.replaceAll(/\s+/g, ' ')).toBe(
      'Last update done (yesterday): agent:claude 2.1.352 → 2.1.353'
    );
    await expect(notice.scrollWidth).toBe(notice.clientWidth);
    if (window.innerWidth >= 768) {
      const range = document.createRange();
      range.selectNodeContents(notice);
      const lineHeight = Number.parseFloat(getComputedStyle(notice).lineHeight);
      await expect(range.getBoundingClientRect().height).toBeLessThanOrEqual(
        lineHeight
      );
    }

    const claude = within(canvas.getByRole('row', { name: /Claude Code/ }));
    const info = claude.getByRole('button', {
      name: 'Claude Code update details',
    });
    const versions = [
      claude.getByText('2.1.0'),
      claude.getByText('Update available'),
      info,
      claude.getByText('→ 2.1.251'),
    ].map(element => element.getBoundingClientRect());
    const gap = versions[1].left - versions[0].right;
    await expect(gap).toBeGreaterThan(0);
    for (const [index, box] of versions.slice(1).entries()) {
      const previous = versions[index];
      await expect(box.left - previous.right).toBeCloseTo(gap, 1);
      await expect(box.top + box.height / 2).toBeCloseTo(
        previous.top + previous.height / 2,
        1
      );
    }
    await expect(getComputedStyle(info).borderTopWidth).toBe('0px');

    const update = claude
      .getByRole('button', { name: 'Update' })
      .getBoundingClientRect();
    const release = claude
      .getByRole('button', { name: 'Claude Code release notes' })
      .getBoundingClientRect();
    const manual = canvas
      .getByRole('button', { name: 'How to update Node.js' })
      .getBoundingClientRect();
    await expect(manual.left).toBeCloseTo(update.left, 1);
    await expect(release.top + release.height / 2).toBeCloseTo(
      update.top + update.height / 2,
      1
    );

    await expect(canvas.getByText('This node')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Check angelthesis now' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'How to update git' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'How to update Node.js' })
    ).toBeVisible();
    await expect(canvas.getByText('Restart pending')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Could not check' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('region', { name: 'node-2: up to date' })
    ).toBeVisible();

    const toggle = canvas.getByRole('button', { name: '3 advisories' });
    await userEvent.click(toggle);
    const cell = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.advisory-row td')
    );
    await waitFor(() => expect(cell).toBeVisible());
    const table = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.updates-table table')
    );
    await expect(cell.getBoundingClientRect().width).toBeGreaterThan(
      table.getBoundingClientRect().width * 0.9
    );
  },
};

/** @type {StoryObj<typeof NodeUpdatesCard>} */
export const ReleaseNotesByNode = {
  beforeEach: () => {
    const nodes = [
      ['n_1', 'Primary', '0.3.0'],
      ['n_2', 'Satellite', '0.3.1'],
    ].map(([id, name, installed], index) =>
      row({
        id,
        name,
        self: index === 0,
        role: index === 0 ? 'primary' : 'satellite',
        report: {
          ...row({}).report,
          items: [
            ...ITEMS.filter(component => component.state === 'outdated'),
            item({
              id: 'agent:codex',
              label: 'Codex',
              installed: '1.0.0',
              latest: '1.1.0',
            }),
            item({
              id: 'vespiary',
              label: 'Vespiary',
              kind: 'vespiary',
              installed,
              latest: '0.3.2',
            }),
          ],
        },
      })
    );
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/updates' ? { nodes } : {}
    );
    const post = spyOn(api, 'post').mockResolvedValue(null);
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response('## 0.3.2 (2026-12-20)\n- Vespiary improvements')
    );
    return () => {
      get.mockRestore();
      post.mockRestore();
      fetch.mockRestore();
    };
  },
  render: () => html`<${UpdatesPage} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const primary = await canvas.findByRole('table', {
      name: 'Updates for Primary',
    });
    const satellite = canvas.getByRole('table', {
      name: 'Updates for Satellite',
    });
    await expect(canvas.queryByLabelText('Node and component')).toBeNull();
    for (const [table, installed] of [
      [primary, '0.3.0'],
      [satellite, '0.3.1'],
    ]) {
      const updates = within(/** @type {HTMLElement} */ (table));
      for (const label of [
        'Claude Code',
        'Codex',
        'git',
        'Node.js',
        'Vespiary',
      ]) {
        await expect(
          updates.getByRole('button', { name: `${label} release notes` })
        ).toBeVisible();
      }
      await userEvent.click(
        updates.getByRole('button', { name: 'Vespiary release notes' })
      );
      const dialog = canvas.getByRole('dialog', {
        name: 'Vespiary release notes',
      });
      const heading = await within(dialog).findByText(
        `What's new since your version (${installed})`
      );
      await expect(heading).toBeVisible();
      await expect(
        within(dialog).getByText('Vespiary improvements')
      ).toBeVisible();
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Close' })
      );
    }

    await userEvent.click(
      within(satellite).getByRole('button', { name: 'git release notes' })
    );
    const dialog = canvas.getByRole('dialog', { name: 'git release notes' });
    await expect(
      within(dialog).getByRole('link', { name: 'Upstream changelog' })
    ).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Close' })
    );
  },
};

/** @type {StoryObj<typeof NodeUpdatesCard>} */
export const InstallMethods = {
  args: {
    node: row({
      report: {
        ...row({}).report,
        items: [
          ...ITEMS,
          item({
            id: 'agent:codex',
            label: 'Codex',
            install: 'package',
            source: 'pacman codex',
            state: 'waiting',
            command: 'sudo pacman -Syu codex',
            note: 'Latest in your package manager: 1.0.0.',
          }),
          item({
            id: 'system:ollama',
            label: 'Ollama',
            kind: 'system',
            install: 'other',
            docsUrl: 'https://docs.ollama.com/faq',
          }),
          item({
            id: 'system:tmux',
            label: 'tmux',
            kind: 'system',
            install: 'none',
            state: 'missing',
          }),
          item({ id: 'agent:custom', label: 'Custom CLI', install: 'other' }),
          item({
            id: 'agent:root',
            label: 'Root npm',
            install: 'npm',
            command: 'sudo npm install --global example',
          }),
          item({
            id: 'agent:native',
            label: 'Standalone',
            install: 'native',
            applicable: true,
          }),
          item({
            id: 'agent:image',
            label: 'Image',
            install: 'image',
            command: 'docker build .',
          }),
          item({
            id: 'agent:checkout',
            label: 'Checkout',
            install: 'checkout',
            command: 'git pull --ff-only',
          }),
          item({ id: 'agent:tarball', label: 'Tarball', install: 'tarball' }),
        ],
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const cells = canvasElement.querySelectorAll(
      '.updates-table tbody tr > td:last-child'
    );
    await expect(cells).toHaveLength(13);
    for (const cell of cells) {
      await expect(cell.querySelector('button,a')).toBeVisible();
    }
    await userEvent.click(
      canvas.getByRole('button', { name: 'How to update Ollama' })
    );
    await expect(
      canvas.getByRole('link', { name: 'Ollama update docs' })
    ).toHaveAttribute('href', 'https://docs.ollama.com/faq');
    await userEvent.keyboard('{Escape}');
    await expect(
      canvas.getByText('Waiting for the distro package')
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'How to update Root npm' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Copy command' })
    ).toBeVisible();
  },
};

const ROOT_NOTE = 'Upgrading requires root.';
const GIT_NOTE = `apt owns git. ${ROOT_NOTE} Latest in your package manager: 1:2.43.0-1ubuntu7.5.`;
const UNPACKED =
  'unpacked straight into /usr/local: Vespiary only switches a release folder behind a link';
const RESTART =
  'Before restarting, rerun vespiary install service in the existing scope (--systemd-system with sudo or --systemd-user as the service user). Keep --home, any --config override and --user for a system unit.';
const COMMAND = 'vespiary install service --systemd-user';
const PANEL_NODE = row({
  report: {
    ...row({}).report,
    items: [
      ITEMS[0],
      { ...ITEMS[1], install: 'package', note: GIT_NOTE },
      item({
        id: 'system:curl',
        label: 'curl',
        kind: 'system',
        install: 'package',
        state: 'current',
        installed: '8.5.0',
        latest: '8.5.0',
        note: `apt owns curl. ${ROOT_NOTE} Latest in your package manager: 8.5.0.`,
      }),
      {
        ...ITEMS[2],
        install: 'tarball',
        command: 'sudo install node /usr/local/bin/node',
        note: UNPACKED,
      },
      {
        ...ITEMS[3],
        kind: 'vespiary',
        installed: '0.3.0-rc.3',
        latest: '0.2.0',
        restartPending: false,
        install: 'checkout',
        note: `newer than the latest release 0.2.0 ${RESTART}`,
        command: COMMAND,
      },
      ITEMS[4],
      item({
        id: 'system:tmux',
        label: 'tmux',
        kind: 'system',
        state: 'missing',
      }),
      item({ id: 'system:jq', label: 'jq', kind: 'system', state: 'waiting' }),
      item({
        id: 'system:service',
        label: 'Daemon',
        kind: 'system',
        state: 'current',
        restartPending: true,
      }),
    ],
  },
});

/** @type {StoryObj<typeof NodeUpdatesCard>} */
export const AheadOfCachedLatest = {
  render: () =>
    html`<${ComponentsTable}
      node=${row({ report: { ...row({}).report, items: [item({ id: 'agent:codex', label: 'Codex', install: 'npm', state: 'current', installed: '2.1.5', latest: '2.1.3', command: 'npm install --global @openai/codex@2.1.3' })] } })}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Up to date')).toBeVisible();
    await expect(canvas.queryByText('→ 2.1.3')).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Codex update details' })
    );
    await expect(
      canvas.getByRole('group', { name: 'Codex update details' })
    ).toHaveTextContent('Installed with npm.');
    await expect(
      canvas.queryByRole('button', { name: 'Copy command' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof NodeUpdatesCard>} */
export const NarrowComponentPanel = {
  render: () =>
    html`<div class=${styles.narrow}>
      <${ComponentsTable} node=${PANEL_NODE} />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const rows = [...canvasElement.querySelectorAll('.component-update-row')];
    await expect(rows).toHaveLength(9);
    for (const componentRow of rows) {
      const inline = componentRow.cloneNode(true);
      if (!(inline instanceof HTMLElement)) {
        throw new Error('Expected a component table row');
      }
      inline
        .querySelectorAll('[popover], [hidden]')
        .forEach(node => node.remove());
      await expect(inline.textContent).not.toMatch(
        /owns |requires root|package manager:|unpacked straight|Before restarting/
      );
      await expect(getComputedStyle(componentRow.children[1]).whiteSpace).toBe(
        'nowrap'
      );
    }
    await expect(canvas.getAllByText('Needs root')).toHaveLength(2);
    for (const status of [
      'Update available',
      'Up to date',
      'Pre-release',
      'Latest unknown',
      'Not installed',
      'Waiting for the distro package',
      'Restart pending',
    ]) {
      await expect(canvas.getByText(status)).toBeVisible();
    }
    const git = canvas.getByRole('button', { name: 'git update details' });
    await expect(git).toHaveAccessibleDescription(
      /apt manages git.*Latest in your package manager/
    );
    git.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    await userEvent.hover(git);
    await expect(
      canvas.getByRole('group', { name: 'git update details' })
    ).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect(
      canvas.queryByRole('group', { name: 'git update details' })
    ).toBeNull();

    // Entering from the previous control exercises the keyboard focus path.
    const wrap = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.table-wrap')
    );
    wrap.scrollLeft = 0;
    /** @type {HTMLElement} */ (
      canvas.getByRole('button', { name: 'Claude Code release notes' })
    ).focus();
    await userEvent.tab();
    await expect(git).toHaveFocus();
    const group = canvas.getByRole('group', { name: 'git update details' });
    await expect(group).toBeVisible();
    await userEvent.tab();
    await expect(
      within(group).getByRole('button', { name: 'Copy command' })
    ).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect(git).toHaveFocus();
    await userEvent.pointer({ keys: '[TouchA]', target: git });
    await expect(
      canvas.getByRole('group', { name: 'git update details' })
    ).toBeVisible();

    await userEvent.click(
      canvas.getByRole('button', { name: 'How to update Vespiary' })
    );
    const instructions = canvas.getByRole('group', {
      name: 'How to update Vespiary',
    });
    await expect(within(instructions).getByText(RESTART)).toBeVisible();
    await expect(within(instructions).getByText(COMMAND)).toBeVisible();
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(
      undefined
    );
    try {
      await userEvent.click(
        within(instructions).getByRole('button', { name: 'Copy command' })
      );
      await expect(copy).toHaveBeenCalledWith(COMMAND);
    } finally {
      copy.mockRestore();
    }
  },
};
