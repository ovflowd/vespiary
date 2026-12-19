import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  CurrentNode,
  NodeUpdatesCard,
} from '../../pages/updates/node-updates.mjs';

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
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('this node')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Check angelthesis now' })
    ).toBeVisible();
    await expect(canvas.getByRole('button', { name: 'manual' })).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'helper needed' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'restart pending' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'could not check' })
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
    await expect(
      canvas.getByRole('link', { name: 'Ollama update docs' })
    ).toHaveAttribute('href', 'https://docs.ollama.com/faq');
    await expect(
      canvas.getByRole('button', { name: 'waiting for the distro package' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', {
        name: 'Copy the command that updates Root npm',
      })
    ).toBeVisible();
  },
};
