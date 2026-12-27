import { expect, within } from 'storybook/test';

import { ProviderTable } from '../providers.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const BOTH_ROLES = { orchestrator: true, swarm: true };

const PROVIDERS = [
  {
    id: 'claude',
    label: 'Claude Code',
    enabled: true,
    capabilities: BOTH_ROLES,
    detected: { installed: true, version: '2.1.0', authenticated: true },
    login: { via: 'account', account: { id: 'acc_1', label: 'work' } },
  },
  {
    id: 'codex',
    label: 'Codex',
    enabled: true,
    capabilities: BOTH_ROLES,
    detected: {
      installed: true,
      version: '0.40.0',
      authenticated: false,
    },
    login: { needed: false },
    roles: { orchestrator: 'Codex can’t lead on this node' },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    enabled: true,
    capabilities: BOTH_ROLES,
    detected: { installed: false, detail: 'opencode: command not found' },
  },
  {
    id: 'ollama',
    label: 'Ollama',
    enabled: true,
    capabilities: { swarm: true },
    detected: {
      installed: false,
      detail:
        'Ollama not found: vespiary install runtime ollama; OpenCode, which runs it, is missing: vespiary install agents opencode',
      local: {
        supported: true,
        installed: false,
        running: false,
        url: 'http://127.0.0.1:11434',
        models: [],
      },
    },
  },
  {
    id: 'mlx',
    label: 'MLX',
    enabled: false,
    capabilities: { swarm: true },
    detected: {
      installed: false,
      detail: 'MLX runs only on darwin-arm64, not linux-x64',
      local: { supported: false, installed: false, running: false },
    },
  },
];

/** @type {Meta<typeof ProviderTable>} */
export default {
  title: 'Data/ProviderTable',
  component: ProviderTable,
  args: { list: PROVIDERS },
};

/**
 * Each status is a short badge with its explanation in the tooltip, and a
 * missing CLI or runtime has a button that copies its install command
 * without making the row taller.
 *
 * @type {StoryObj<typeof ProviderTable>}
 */
export const StatusCells = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // Ollama's row differs from MLX's only by the copy button beside its
    // badge, which must neither make it taller nor wrap below the badge. As
    // cards on a phone the last one ends without a gap.
    const [ollama = 0, mlx = 0] = ['Ollama', 'MLX'].map(
      name =>
        canvas
          .getByRole('rowheader', { name })
          .closest('tr')
          ?.getBoundingClientRect().height ?? 0
    );
    if (window.innerWidth >= 768) {
      await expect(Math.abs(ollama - mlx)).toBeLessThan(1);
    }

    await expect(canvas.getByText('Unsupported')).toHaveTextContent(
      'Unsupported, MLX runs only on darwin-arm64, not linux-x64'
    );
    await expect(canvas.getByText('Not needed')).toHaveTextContent(
      /runs none of its jobs/
    );
    await expect(canvas.getByText(/^No orchestrator/)).toHaveTextContent(
      /Codex can’t lead on this node/
    );

    const copy = canvas.getByRole('button', {
      name: 'Copy the install command for Ollama',
    });
    await expect(copy).toHaveAccessibleDescription(
      'vespiary install runtime ollama && vespiary install agents opencode'
    );
    const size = copy.getBoundingClientRect();
    const height = Number.parseFloat(
      getComputedStyle(copy).getPropertyValue('--control-sm')
    );
    const rem = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize
    );
    await expect(size.width / rem).toBeCloseTo(height);
    await expect(size.height).toBe(size.width);
  },
};

/**
 * Disabled MLX stays manageable even when no node can run it.
 *
 * @type {StoryObj<typeof ProviderTable>}
 */
export const LinuxCluster = {
  args: {
    nodes: [
      { name: 'node-1', platform: 'linux' },
      { name: 'node-2', platform: 'linux' },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('rowheader', { name: 'MLX' })).toBeVisible();
    await expect(canvas.getByText('Disabled')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Enable MLX (local)' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('rowheader', { name: 'Ollama' })
    ).toBeVisible();
  },
};

/**
 * A Mac satellite in a Linux cluster: MLX stays, named with where it runs.
 *
 * @type {StoryObj<typeof ProviderTable>}
 */
export const MacSatellite = {
  args: {
    nodes: [
      { name: 'node-1', platform: 'linux' },
      { name: 'node-4', platform: 'darwin' },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('rowheader', { name: 'MLX on node-4' })
    ).toBeVisible();
  },
};
