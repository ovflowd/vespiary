import { expect, fn, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import {
  FitBadge,
  InstalledModels,
  ModelCard,
  PullProgress,
} from '../model-catalogue.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const GB = 1e9;

const QWEN3 = {
  runtime: 'ollama',
  name: 'qwen3',
  family: 'Qwen3',
  description:
    'Qwen3 is the latest generation of large language models in Qwen series.',
  license: 'Apache-2.0',
  tags: ['tools', 'thinking'],
  variants: [
    {
      id: 'qwen3:8b',
      label: '8b',
      sizeBytes: 5.2 * GB,
      requiredBytes: 6.24 * GB,
      context: '40K',
      default: true,
      fits: [
        {
          nodeId: 'n1',
          node: 'node-1',
          level: 'gpu',
          text: "fits node-1's 16 GB GPU",
        },
        {
          nodeId: 'n2',
          node: 'mac',
          level: 'gpu',
          text: "fits mac's 32 GB unified memory",
        },
      ],
    },
    {
      id: 'qwen3:30b',
      label: '30b',
      sizeBytes: 19 * GB,
      requiredBytes: 22.8 * GB,
      context: '256K',
      fits: [
        {
          nodeId: 'n1',
          node: 'node-1',
          level: 'partial',
          text: "partly on node-1's CPU: more than its 16 GB GPU",
        },
        {
          nodeId: 'n2',
          node: 'mac',
          level: 'none',
          text: 'too big for mac (21 GB needed)',
        },
      ],
    },
  ],
};

const QWEN3_MLX = {
  runtime: 'mlx',
  name: 'qwen3-mlx',
  family: 'Qwen3 (MLX)',
  license: 'Apache-2.0',
  tags: ['tools', 'thinking'],
  variants: [
    {
      id: 'mlx-community/Qwen3-8B-4bit',
      label: '8B 4bit',
      sizeBytes: 4.6 * GB,
      requiredBytes: 5.52 * GB,
      context: '40K',
      fits: [
        {
          nodeId: 'n2',
          node: 'mac',
          level: 'gpu',
          text: "fits mac's 32 GB unified memory",
        },
      ],
    },
  ],
};

const NODE = {
  node: { id: 'n1', name: 'node-1', role: 'standalone' },
  error: null,
  runtimes: [
    {
      runtime: 'ollama',
      url: 'http://127.0.0.1:11434',
      supported: true,
      running: true,
      error: null,
      models: [
        {
          name: 'qwen3:8b',
          sizeBytes: 5.2 * GB,
          detail: '8.2B Q4_K_M',
          modifiedAt: Date.now() - 3 * 86_400_000,
          loaded: true,
          lastUsedAt: Date.now() - 3_600_000,
        },
        {
          name: 'gemma3:4b',
          sizeBytes: 3.3 * GB,
          detail: '4.3B Q4_K_M',
          modifiedAt: Date.now() - 86_400_000,
          loaded: false,
          lastUsedAt: null,
        },
      ],
    },
  ],
  pulls: [
    {
      runtime: 'ollama',
      model: 'qwen3:30b',
      state: 'running',
      status: 'pulling a3de86cd1c13',
      completedBytes: 7.4 * GB,
      totalBytes: 19 * GB,
      startedAt: Date.now() - 60_000,
      finishedAt: null,
      error: null,
    },
  ],
};

/** @type {Meta<typeof ModelCard>} */
export default {
  title: 'Data/ModelCard',
  component: ModelCard,
  subcomponents: { FitBadge, PullProgress, InstalledModels },
  args: {
    model: QWEN3,
    installed: new Set(['ollama:qwen3:8b']),
    pulling: new Set(),
    onInstall: fn(),
    target: { id: 'n1', name: 'node-1' },
  },
};

/**
 * A model's sizes, each with where it fits; the target node has the 8b
 * already, so only the 30b offers Install.
 *
 * @type {StoryObj<typeof ModelCard>}
 */
export const Catalogue = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);

    await expect(canvas.getByText('Installed')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'node-1: GPU + CPU' })
    ).toHaveAccessibleDescription(/partly on node-1's CPU/);

    canvas.getByRole('button', { name: 'Install qwen3:30b' }).click();
    await expect(args.onInstall).toHaveBeenCalledWith(QWEN3.variants[1]);
  },
};

/**
 * Someone who may not install sees the fits only.
 *
 * @type {StoryObj<typeof ModelCard>}
 */
export const ReadOnly = {
  args: { onInstall: undefined, installed: new Set() },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(canvas.queryByRole('button', { name: /^Install/ })).toBeNull();
  },
};

/**
 * An MLX model with a Linux node as the target: Install says MLX does not run
 * there and does nothing.
 *
 * @type {StoryObj<typeof ModelCard>}
 */
export const CannotRunThere = {
  args: { model: QWEN3_MLX, installed: new Set() },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const install = canvas.getByRole('button', {
      name: 'Install mlx-community/Qwen3-8B-4bit',
    });

    await expect(install).toHaveAttribute('aria-disabled', 'true');
    install.click();
    await expect(args.onInstall).not.toHaveBeenCalled();
  },
};

/**
 * A node's models with a pull under way.
 *
 * @type {StoryObj<typeof ModelCard>}
 */
export const Installed = {
  render: () =>
    html`<${InstalledModels} entry=${NODE} onUse=${fn()} onRemove=${fn()} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByRole('progressbar', { name: 'Pulling qwen3:30b' })
    ).toBeVisible();
    await expect(canvas.getByText('in memory')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Remove gemma3:4b' })
    ).toBeVisible();
  },
};

/**
 * How pulls end, and every fit.
 *
 * @type {StoryObj<typeof ModelCard>}
 */
export const States = {
  render: () =>
    html`<div class="stack">
      <${PullProgress} pull=${{ ...NODE.pulls[0], state: 'done' }} />
      <${PullProgress}
        pull=${{ ...NODE.pulls[0], state: 'failed', error: 'file does not exist' }}
      />
      <${PullProgress}
        pull=${{ ...NODE.pulls[0], totalBytes: 0, status: 'pulling manifest' }}
      />
      <div class="row">
        ${['gpu', 'partial', 'cpu', 'none', 'unknown'].map(
          level =>
            html`<${FitBadge}
              fit=${{ node: 'node-1', level, text: `${level} on node-1` }}
            />`
        )}
      </div>
    </div>`,
};
