import { useState } from 'preact/hooks';
import { expect, fn, waitFor, within, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location } from '../../lib/router.mjs';
import { TERMS } from '../../lib/terms.mjs';
import { ModelAction } from '../../pages/integrations/model-action.mjs';
import { ModelsPanel } from '../../pages/integrations/models.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { FitBadge, ModelCard, NodeSummary } from '../model-catalogue.mjs';
import { Installations, PullProgress } from '../model-installation.mjs';
import { InstalledModels } from '../model-inventory.mjs';
import { TermsHost } from '../terms.mjs';
import { openFilters } from './open-filters.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const GB = 1e9;

const QWEN3 = {
  runtime: 'ollama',
  name: 'qwen3',
  sourceUrl: 'https://ollama.com/library/qwen3',
  downloads: 48000000,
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
  sourceUrl: 'https://huggingface.co/mlx-community/Qwen3-8B-4bit',
  downloads: 470230,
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
  subcomponents: {
    FitBadge,
    NodeSummary,
    PullProgress,
    InstalledModels,
    Installations,
  },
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
    await userEvent.click(
      canvas.getByRole('button', { name: 'Fits 1 of 2 nodes' })
    );
    await expect(canvas.getByText('node-1: GPU + CPU')).toHaveTextContent(
      /partly on node-1's CPU/
    );

    canvas.getByRole('button', { name: 'Install qwen3:30b' }).click();
    await expect(args.onInstall).toHaveBeenCalledWith(QWEN3.variants[1]);
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const PhoneLayout = {
  globals: { viewport: { value: 'small', isRotated: false } },
  args: { model: QWEN3_MLX },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const table = canvas.getByRole('table', { name: 'Qwen3 (MLX) sizes' });
    const scroller = table.parentElement;
    if (!scroller) {
      throw new Error('Missing variants table wrapper');
    }
    const tag = within(table).getByText(QWEN3_MLX.variants[0].id).closest('th');
    await expect(tag).toHaveAttribute('scope', 'row');
    await expect(getComputedStyle(tag?.parentElement ?? table).display).toBe(
      'flex'
    );
    await expect(canvasElement.scrollWidth).toBe(canvasElement.clientWidth);
    await expect(scroller.scrollWidth).toBe(scroller.clientWidth);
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
    html`<${InstalledModels}
      nodes=${[NODE]}
      admin
      choose=${fn()}
      select=${fn()}
      nodeId=""
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);

    await expect(
      canvas.getByRole('progressbar', { name: 'Pulling qwen3:30b' })
    ).toBeVisible();
    await expect(canvas.getByText('In memory')).toBeVisible();
    const use = canvas.getByRole('group', { name: 'Use for swarm: gemma3:4b' });
    const options = within(use).getByRole('button', {
      name: 'Use options for gemma3:4b',
    });
    await userEvent.click(options);
    const project = canvas.getByRole('button', { name: 'Use for a project' });
    await expect(project).toBeVisible();
    await userEvent.click(project);
    await expect(options).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(
      canvas.getByRole('button', { name: 'More actions for gemma3:4b' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Remove from a node…' })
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

const installOn = fn(async () => {});
const removeFrom = fn(async () => {});

/** @type {StoryObj<typeof ModelCard>} */
export const ModelDetails = {
  args: {
    inventory: [
      {
        ...NODE,
        runtimes: [
          { ...NODE.runtimes[0], models: [NODE.runtimes[0].models[0]] },
        ],
      },
      ...Array.from({ length: 29 }, (_, i) => ({
        node: {
          id: i === 28 ? 'n2' : `worker-id-${i}`,
          name: i < 2 ? 'worker' : `worker-${i}`,
        },
        runtimes: [],
        pulls: [],
      })),
    ],
    updated: '2025-10-10',
    installOn,
    remove: () => removeFrom,
    selector: () => html`<span>Install on node-1</span>`,
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const panel = canvas.getByRole('tabpanel', { name: 'Overview' });
    const table = within(panel).getByRole('table', { name: 'Qwen3 sizes' });
    const wrapper = table.parentElement;
    await expect(wrapper?.scrollWidth).toBe(wrapper?.clientWidth);
    await expect(panel.scrollWidth).toBe(panel.clientWidth);

    const tab = canvas.getByRole('tab', { name: 'Overview' });
    await userEvent.click(tab);
    await userEvent.tab();
    // The tabs without room are in a list before the panel.
    if (document.activeElement?.tagName === 'SELECT') {
      await userEvent.tab();
    }
    await expect(panel).toHaveFocus();
    await expect(getComputedStyle(panel).outlineStyle).toBe('solid');
    await userEvent.click(
      within(panel).getByRole('heading', { name: 'Installation' })
    );
    await expect(getComputedStyle(panel).outlineStyle).toBe('none');

    const region = within(panel).getByRole('region', { name: 'Installation' });
    const rows = within(region).getAllByRole('listitem');
    await expect(rows).toHaveLength(30);
    await expect(
      within(rows[0]).getByText('node-1')
    ).toHaveAccessibleDescription('n1');
    await expect(within(rows[0]).getByText('In memory')).toBeVisible();
    await userEvent.click(
      within(rows[0]).getByRole('button', {
        name: 'Remove qwen3:8b from node-1',
      })
    );
    await expect(removeFrom).toHaveBeenCalledWith(
      'ollama',
      NODE.runtimes[0].models[0]
    );
    await expect(
      within(rows[1]).getByText('worker (worker-id-0)')
    ).toBeVisible();
    await expect(within(rows[29]).getByText('Not installed')).toBeVisible();
    await userEvent.click(
      within(rows[29]).getByRole('button', {
        name: 'Install qwen3:8b on worker-28',
      })
    );
    await expect(installOn).toHaveBeenCalledWith(
      args.inventory?.[29],
      QWEN3.variants[0]
    );
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const BrowseModels = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async input => {
      const url = String(input);
      if (url.endsWith('/api/v1/models')) {
        return Response.json({ nodes: [{ ...NODE, pulls: [] }] });
      }
      if (url.endsWith('/api/v1/models/catalogue')) {
        return Response.json({
          models: [QWEN3, QWEN3_MLX],
          refreshedAt: '2026-12-18',
        });
      }
      return real(input);
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () => html`<${ModelsPanel} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const chip = await canvas.findByRole('button', { name: 'Ollama' });
    await userEvent.click(chip);
    const result = await canvas.findByRole('link', {
      name: /Qwen3.*Installed on 1 node/,
    });
    await expect(result).toHaveAttribute(
      'href',
      '#/integrations/models/qwen3?category=ollama'
    );
    await expect(canvas.queryByText('Qwen3 (MLX)')).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'All' }));
  },
};

const pull = fn();
/** @type {StoryObj<typeof ModelCard>} */
export const ConfirmInstall = {
  beforeEach: () => {
    const real = globalThis.fetch;
    const previous = location.value;
    const url = window.location.href;
    location.value = {
      path: '/integrations/models/qwen3',
      query: new URLSearchParams('q=Qwen3:30b&size=large&node=missing'),
    };
    pull.mockClear();
    globalThis.fetch = async (input, init) => {
      const path = String(input);
      if (path.endsWith('/models')) {
        return Response.json({
          nodes: [
            { ...NODE, runtimes: [], pulls: [] },
            ...['n3', 'n4'].map(id => ({
              ...NODE,
              node: { ...NODE.node, id, name: 'shared-name' },
              platformArch: 'linux-x64',
              runtimes: [],
              pulls: [],
            })),
          ],
        });
      }
      if (path.endsWith('/models/catalogue')) {
        return Response.json({ models: [QWEN3] });
      }
      if (path.endsWith('/integrations/terms/challenge')) {
        return Response.json({ challengeId: 'review' });
      }
      if (path.endsWith('/models/pull')) {
        pull(init?.method, JSON.parse(String(init?.body)));
        return Response.json({});
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
      window.history.replaceState(null, '', url);
      location.value = previous;
    };
  },
  render: () =>
    html`<div>
      <${ModelsPanel} name="qwen3" /><${ConfirmHost} /><${TermsHost} />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const target = await canvas.findByRole('combobox', { name: 'Install on' });
    await canvas.findByText('qwen3:30b');
    await expect(target).toHaveValue('');
    await expect(
      canvas.queryByRole('button', { name: 'Install 30b' })
    ).toBeNull();
    const options = within(target);
    const supported = options.getByRole('option', {
      name: 'node-1 · GPU + CPU',
    });
    await expect(supported).toHaveValue('n1');
    const unsupported = options.getByRole('option', {
      name: 'shared-name (n3) · unsupported',
    });
    await userEvent.selectOptions(target, unsupported);
    const warning = await canvas.findByText('Not available on this node');
    await expect(warning.parentElement).toHaveClass('notice', 'warn');
    await expect(warning.parentElement).toHaveTextContent(
      'Unsupported architecture (linux-x64)'
    );
    const denied = canvas.getByRole('button', { name: 'Install 30b' });
    await expect(denied).toHaveAttribute('aria-disabled', 'true');
    await expect(
      warning.parentElement?.previousElementSibling
    ).toContainElement(target);
    await expect(
      warning.parentElement?.previousElementSibling
    ).toContainElement(denied);
    await userEvent.selectOptions(target, 'n1');
    await expect(warning).not.toBeInTheDocument();
    const field = target.getBoundingClientRect();
    const action = canvas
      .getByRole('button', { name: 'Install 30b' })
      .getBoundingClientRect();
    if (action.top < field.bottom) {
      await expect(Math.abs(field.top - action.top)).toBeLessThan(1);
    }
    await expect(
      canvas.queryByRole('button', { name: 'Install 8b' })
    ).toBeNull();
    let count = 0;
    for (const [name, model, size] of [
      ['Install 30b', 'qwen3:30b', '18 GiB'],
      ['Install qwen3:8b', 'qwen3:8b', '4.8 GiB'],
    ]) {
      for (const choice of ['Cancel', 'Install']) {
        const button = await canvas.findByRole('button', { name });
        await userEvent.click(button);
        const dialog = await canvas.findByRole('dialog', {
          name: `Install ${model}?`,
        });
        await expect(dialog).toHaveTextContent(`Download ${size} to node-1.`);
        await expect(pull).toHaveBeenCalledTimes(count);
        const closed = new Promise(resolve =>
          dialog.addEventListener('close', resolve, { once: true })
        );
        await userEvent.click(
          within(dialog).getByRole('button', { name: choice })
        );
        await closed;
        if (choice === 'Install') {
          const terms = await canvas.findByRole('dialog', {
            name: /Review Ollama terms/,
          });
          const review = within(terms);
          await expect(pull).toHaveBeenCalledTimes(count);
          await userEvent.click(review.getByRole('checkbox'));
          await userEvent.click(
            review.getByRole('button', { name: 'Accept and continue' })
          );
          count += 1;
          await waitFor(() => expect(pull).toHaveBeenCalledTimes(count));
          await expect(pull).toHaveBeenLastCalledWith('POST', {
            node: 'n1',
            runtime: 'ollama',
            model,
            accepted: true,
            challengeId: 'review',
            termsVersion: TERMS.ollama.version,
          });
        }
        await expect(pull).toHaveBeenCalledTimes(count);
      }
    }
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const ManyNodes = {
  render: () =>
    html`<${InstalledModels}
      nodes=${Array.from({ length: 10 }, (_, i) => ({ ...NODE, node: { id: String(i), name: `worker-${i}` }, pulls: [], runtimes: i < 6 ? NODE.runtimes : [] }))}
      admin
      choose=${fn()}
      select=${fn()}
      nodeId=""
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('row')).toHaveLength(3);
    await expect(
      canvas.getAllByRole('button', { name: '6 nodes' })
    ).toHaveLength(2);
    await expect(
      canvas.getByText(/No local models on worker-6, -7/)
    ).toBeVisible();
  },
};
/** @type {StoryObj<typeof ModelCard>} */
export const ManyModels = {
  render: () =>
    html`<${InstalledModels}
      nodes=${[{ ...NODE, pulls: [], runtimes: [{ ...NODE.runtimes[0], models: Array.from({ length: 42 }, (_, i) => ({ ...NODE.runtimes[0].models[0], name: `qwen3:${i}b` })) }] }]}
      admin
      choose=${fn()}
      select=${fn()}
      nodeId=""
    />`,
};
/** @type {StoryObj<typeof ModelCard>} */
export const NoModels = {
  render: () =>
    html`<${InstalledModels}
      nodes=${[{ ...NODE, pulls: [], runtimes: [] }]}
      admin
      choose=${fn()}
      select=${fn()}
      nodeId=""
      install=${fn()}
    />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('No installed models')).toBeVisible();
    await expect(canvas.queryByText(/No local models/)).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Install on…' })
    ).toBeVisible();
  },
};
/** @type {StoryObj<typeof ModelCard>} */
export const FiltersActive = {
  beforeEach: BrowseModels.beforeEach,
  render: BrowseModels.render,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openFilters(canvasElement);
    const capability = await canvas.findByRole('button', {
      name: /Capability · Any/,
    });
    await userEvent.click(capability);
    await userEvent.click(canvas.getByRole('button', { name: 'Tools' }));
    const clear = await canvas.findByRole('button', {
      name: 'Remove Capability · Tools',
    });
    await expect(canvas.getByText('Reset filters')).toBeVisible();
    await userEvent.click(clear);
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const PullElsewhereWhileFiltered = {
  render: () =>
    html`<${InstalledModels}
      nodes=${[
        { ...NODE, pulls: [] },
        { ...NODE, node: { id: 'n2', name: 'mac' }, runtimes: [] },
      ]}
      admin
      choose=${fn()}
      select=${fn()}
      nodeId="n1"
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('progressbar', { name: 'Pulling qwen3:30b' })
    ).toBeVisible();
    await expect(canvas.getByText('mac', { selector: 'strong' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const PullKeepsChosenNode = {
  beforeEach: () => {
    const get = api.get;
    api.get = async path =>
      path === '/models'
        ? {
            nodes: [
              {
                ...NODE,
                node: { id: 'n2', name: 'mac' },
                runtimes: [],
                pulls: [],
              },
              { ...NODE, pulls: [] },
            ],
          }
        : { models: [] };
    return () => {
      api.get = get;
    };
  },
  render: () => html`<${ModelsPanel} />`,
  play: async ({ canvas }) => {
    await canvas.findByRole('table', { name: 'Installed models' });
    await userEvent.click(canvas.getByRole('button', { name: 'Pull model' }));
    const modal = await canvas.findByRole('dialog');
    const dialog = within(modal);
    const node = dialog.getByRole('combobox', { name: 'Install on' });
    const pullButton = dialog.getByRole('button', { name: 'Pull model' });
    await expect(node).toHaveValue('n2');
    await userEvent.selectOptions(node, 'n1');
    const model = dialog.getByRole('textbox', { name: 'Model' });
    await userEvent.type(model, 'qwen3:8b');
    await expect(node).toHaveValue('n1');
    await expect(
      dialog.getByText('node-1 already has qwen3:8b.')
    ).toBeVisible();
    await expect(pullButton).toBeDisabled();
    await userEvent.selectOptions(node, 'n2');
    await expect(pullButton).toBeEnabled();
  },
};

/** @type {(nodes: any[]) => void} */
let report;
const removedFrom = fn(async () => {});

/**
 * News from the nodes never moves a removal to another node than the one the
 * dialog names.
 *
 * @type {StoryObj<typeof ModelCard>}
 */
export const ChosenNodeGoesAway = {
  render: () => {
    const both = ['n1', 'n2'].map(id => ({
      ...NODE,
      node: { id, name: `worker-${id}` },
      pulls: [],
    }));
    const Dialog = () => {
      const [nodes, setNodes] = useState(both);
      report = setNodes;
      return html`<${ModelAction}
        action="Remove from a node…"
        row=${{ runtime: 'ollama', name: 'qwen3:8b', copies: [] }}
        nodes=${nodes}
        nodeId=""
        close=${fn()}
        reload=${fn()}
        remove=${removedFrom}
      />`;
    };
    return html`<${Dialog} />`;
  },
  play: async ({ canvas }) => {
    const picker = await canvas.findByRole('combobox', { name: 'Remove from' });
    await expect(picker).toHaveValue('n1');
    const [first, second] = ['n1', 'n2'].map(id => ({
      ...NODE,
      node: { id, name: `worker-${id}` },
      pulls: [],
    }));
    const review = canvas.getByRole('button', { name: 'Review removal' });
    /** @type {[any[], string][]} */
    const changes = [
      [[second], 'worker-n1 is no longer in the cluster.'],
      [[{ ...first, error: 'offline' }, second], 'Cannot reach worker-n1.'],
      [
        [{ ...first, runtimes: [] }, second],
        'worker-n1 no longer has qwen3:8b.',
      ],
    ];
    for (const [news, message] of changes) {
      report(news);
      const notice = await canvas.findByText(message);
      await expect(notice).toBeVisible();
      await expect(picker).toHaveValue('n1');
      await expect(review).toBeDisabled();
    }
    await userEvent.selectOptions(picker, 'n2');
    await expect(review).toBeEnabled();
    await expect(removedFrom).not.toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const ReviewRemoval = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/models')) {
        return Response.json({
          nodes: ['n1', 'n2'].map(id => ({
            ...NODE,
            node: { ...NODE.node, id },
            pulls: [],
          })),
        });
      }
      if (String(input).endsWith('/models/catalogue')) {
        return Response.json({ models: [QWEN3] });
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  },
  render: () => html`<div><${ModelsPanel} /><${ConfirmHost} /></div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const summaries = await canvas.findAllByRole('button', { name: '2 nodes' });
    await userEvent.click(summaries[0]);
    const nodes = within(canvas.getByRole('group', { name: '2 nodes' }));
    await expect(nodes.getByText('node-1 (n2)')).toHaveTextContent(/Pulled/);
    await userEvent.keyboard('{Escape}');
    for (const id of ['n1', 'n2']) {
      const more = await canvas.findByRole('button', {
        name: 'More actions for qwen3:8b',
      });
      await userEvent.click(more);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Remove from a node…' })
      );
      const picker = await canvas.findByRole('combobox', {
        name: 'Remove from',
      });
      const label = `node-1 (${id})`;
      await userEvent.selectOptions(
        picker,
        within(picker).getByRole('option', { name: label })
      );
      await expect(picker).toHaveValue(id);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Review removal' })
      );
      const confirm = await canvas.findByRole('alertdialog', {
        name: 'Remove qwen3:8b?',
      });
      await expect(confirm).toHaveTextContent(`deleted from ${label}`);
      await userEvent.click(
        within(confirm).getByRole('button', { name: 'Cancel' })
      );
      await waitFor(() => expect(confirm).not.toHaveAttribute('open'));
    }
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const RetryPullProgress = {
  beforeEach: () => {
    const get = api.get;
    const first = {
      ...NODE,
      node: { id: 'first', name: 'First node' },
      pulls: [{ model: 'first-model', state: 'running' }],
    };
    const second = {
      ...NODE,
      node: { id: 'second', name: 'Second node' },
      pulls: [{ model: 'second-model', state: 'running' }],
    };
    let attempts = 0;
    api.get = async path => {
      if (path === '/models') {
        return { nodes: [first, second] };
      }
      if (path === '/models/catalogue') {
        return { models: [] };
      }
      if (path === '/models?node=first') {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('Temporary connection failure');
        }
        if (attempts === 2) {
          return {
            nodes: [{ ...first, error: 'Node is offline', pulls: [] }],
          };
        }
      }
      const node = path === '/models?node=first' ? first : second;
      return {
        nodes: [{ ...node, pulls: [{ ...node.pulls[0], state: 'done' }] }],
      };
    };
    return () => {
      api.get = get;
    };
  },
  render: () => html`<${ModelsPanel} />`,
  play: async ({ canvas }) => {
    const error = await canvas.findByText(
      'Temporary connection failure',
      {},
      { timeout: 5000 }
    );
    await expect(error).toBeVisible();
    await canvas.findByText('second-model', { selector: 'code' });
    await expect(canvas.getByText('Pulling first-model')).toBeVisible();
    // An unreachable node answers normally, with its error in the entry.
    await canvas.findByText('Node is offline', {}, { timeout: 7000 });
    await expect(canvas.getByText('Pulling first-model')).toBeVisible();
    await canvas.findByText(
      'first-model',
      { selector: 'code' },
      { timeout: 12000 }
    );
    await expect(canvas.queryByText('Node is offline')).toBeNull();
  },
};

/** @type {StoryObj<typeof ModelCard>} */
export const ThirtyNodes = {
  args: {
    model: {
      ...QWEN3,
      variants: [
        {
          ...QWEN3.variants[0],
          fits: Array.from({ length: 30 }, (_, i) => ({
            nodeId: `n${i + 1}`,
            node: `node-${i + 1}`,
            level: i === 29 ? 'gpu' : 'none',
            text: i === 29 ? 'Fits in GPU memory' : 'Insufficient memory',
          })),
        },
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const name = 'Fits 1 of 30 nodes';
    const trigger = canvas.getByRole('button', { name });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const panel = canvas.getByRole('group', { name });
    const list = within(panel).getByRole('list');
    await expect(list.children).toHaveLength(30);
    await expect(list.firstElementChild).toHaveTextContent('node-30: GPU');
    await expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    await userEvent.tab();
    await expect(list).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect(trigger).toHaveFocus();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  },
};
