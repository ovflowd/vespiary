import { expect, fireEvent, spyOn, within, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { Timeline } from '../../pages/integrations/activity.mjs';
import { CatalogPanel, listings } from '../../pages/integrations/catalog.mjs';
import { History, Mirror } from '../../pages/integrations/hubs.mjs';
import { starters } from '../../pages/integrations/listings.mjs';
import { Policies } from '../../pages/integrations/policies.mjs';
import { Sources } from '../../pages/integrations/sources.mjs';
import {
  Installed as Inventory,
  Store,
} from '../../pages/integrations/store.mjs';
import { JobCatalog } from '../../pages/job.mjs';
import { Marketplace, MarketplaceDetail } from '../marketplace.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const items = listings({});
/** @type {Meta<typeof Marketplace>} */
export default {
  title: 'Data/AgentCatalog',
  component: Marketplace,
  subcomponents: { MarketplaceDetail },
  args: {
    path: '/integrations/marketplace',
    categories: { servers: 'MCP servers', skills: 'Skills' },
    items,
  },
};
/** @type {StoryObj<typeof Marketplace>} */
export const Browse = {};
/** @type {StoryObj<typeof Marketplace>} */
export const Details = {
  render: () =>
    html`<${MarketplaceDetail} item=${items[0]} metadata=${items[0].meta}>
      <pre>${JSON.stringify(items[0].tools, null, 2)}</pre>
    <//>`,
};

/** @type {StoryObj<typeof Marketplace>} */
export const JobAvailability = {
  render: () =>
    html`<${JobCatalog}
      catalog=${{ servers: [{ name: 'manuals', tools: ['search', 'read'], used: ['read'] }], skills: [{ name: 'pdf', version: 'v2' }] }}
    />`,
};

/** @type {StoryObj<typeof Marketplace>} */
export const ToolPolicies = {
  render: () =>
    html`<${Policies}
      initial=${{ action: 'save', server: { ...items[0], tools: [...items[0].tools, { name: 'write', policy: 'deny' }] } }}
      apply=${() => {}}
    />`,
};
/** @type {StoryObj<typeof Marketplace>} */
export const OfflineHub = {
  render: () =>
    html`<${Mirror}
        hub=${{ source: { name: 'manuals', url: 'offline' }, index: '[]' }}
        apply=${() => {}}
      /><${History}
        rows=${[{ hub: 'manuals', kind: 'skill', name: 'guide', version: '1', at: 1700000000000, signer: 'unsigned' }]}
      /> `,
};

/** @type {StoryObj<typeof Marketplace>} */
export const Installed = {
  render: () =>
    html`<${Inventory}
      nodes=${[{ node: { name: 'Laptop', id: 'local' }, runtimes: [{ runtime: 'ollama', models: [{ name: 'qwen3:8b' }] }] }]}
      list=${{ loading: false }}
      items=${[]}
      pins=${[{ ...items[0], entry: { approved: true } }]}
    />`,
};
/** @type {StoryObj<typeof Marketplace>} */
export const Skill = {
  render: () =>
    html`<${MarketplaceDetail}
      item=${{ name: 'Review notes', category: 'skills', publisher: 'Vespiary', icon: 'integrations', tags: ['review'], version: '1.0', description: 'Summarize review findings.', status: 'verified', files: { 'SKILL.md': 'List findings by severity.' } }}
      metadata="Signed collection"
      action=${html`<button>Install</button>`}
      >Review agent access.<//
    >`,
};
/** @type {StoryObj<typeof Marketplace>} */
export const Hubs = {
  render: () => html`<${Sources} data=${{}} reload=${async () => {}} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Add hub' }));
  },
};
/** @type {StoryObj<typeof Marketplace>} */
export const Activity = {
  render: () =>
    html`<${Timeline}
      rows=${[{ at: 1700000000000, actor: 'Owner', name: 'guide', category: 'skills', event: 'update', before: '1', after: '2', node: 'Installation' }]}
    />`,
};

/** @type {StoryObj<typeof Marketplace>} */
export const AllKinds = {
  beforeEach: () => {
    const original = globalThis.fetch;
    const entries = new Map(
      /** @type {[string,unknown][]} */ ([
        ['/integrations', { integrations: [] }],
        [
          '/integrations/kinds',
          {
            kinds: [
              {
                kind: 'codex',
                group: 'agent',
                label: 'OpenAI Codex',
                signIn: true,
              },
            ],
          },
        ],
        ['/models', { nodes: [] }],
        [
          '/models/catalogue',
          {
            models: [
              {
                name: 'qwen3',
                family: 'Qwen3',
                runtime: 'ollama',
                description: 'Qwen3 for Ollama.',
                tags: ['tools'],
                downloads: 1200,
                updatedAt: '2026-12-18',
                variants: [{ id: 'qwen3:8b', sizeBytes: 5200000000, fits: [] }],
              },
            ],
          },
        ],
        [
          '/mcp-servers',
          {
            bundled: {
              items: [
                {
                  name: 'review-notes',
                  publisher: 'Vespiary',
                  version: '1.0',
                  checksum: 'example',
                  description: 'Summarize findings.',
                  tags: ['review'],
                  status: 'verified',
                },
              ],
            },
          },
        ],
      ])
    );
    globalThis.fetch = async input => {
      const path = String(input).split('/api/v1')[1] ?? '';
      if (entries.has(path)) {
        return Response.json(entries.get(path));
      }
      return original(input);
    };
    return () => {
      globalThis.fetch = original;
    };
  },
  render: () => html`<${Store} marketplace=${true} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('link', { name: /Qwen3/ });
    canvas.getByRole('link', { name: /OpenAI Codex/ });
    canvas.getByRole('link', { name: /review-notes/ });
    canvas.getByRole('link', { name: /filesystem/ });
  },
};

/** @type {StoryObj<typeof Marketplace>} */
export const EditDisabledServer = {
  beforeEach: () => {
    let server = { ...starters[0], name: 'manuals', global: true };
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/projects'
        ? { projects: [] }
        : {
            servers: { manuals: { server, revision: JSON.stringify(server) } },
          }
    );
    const post = spyOn(api, 'post').mockImplementation(async (_path, body) => {
      server = /** @type {any} */ (body).server;
      return {};
    });
    return () => {
      get.mockRestore();
      post.mockRestore();
    };
  },
  render: () => html`<${CatalogPanel} id="servers__manuals_" />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const disable = await canvas.findByRole('button', {
      name: /Disable and request/,
    });
    await userEvent.click(disable);
    await canvas.findByRole('button', { name: /Enable and request/ });
    const enabled = { ...starters[0], name: 'manuals', global: true };
    const disabled = { ...enabled, global: false };
    await expect(api.post).toHaveBeenLastCalledWith('/mcp-servers', {
      action: 'save',
      reviewedRevision: JSON.stringify(enabled),
      server: disabled,
    });
    await userEvent.click(canvas.getByText('Edit declaration'));
    const editor = /** @type {HTMLTextAreaElement} */ (
      canvas.getByLabelText('Catalog action (JSON)')
    );
    const action = JSON.parse(editor.value);
    action.server.args = ['docs'];
    await fireEvent.input(editor, {
      target: { value: JSON.stringify(action) },
    });
    await userEvent.click(canvas.getByRole('button', { name: 'Apply action' }));
    await expect(api.post).toHaveBeenLastCalledWith('/mcp-servers', {
      action: 'save',
      reviewedRevision: JSON.stringify(disabled),
      server: {
        ...starters[0],
        name: 'manuals',
        global: false,
        args: ['docs'],
      },
    });
    const edited = { ...disabled, args: ['docs'] };
    await userEvent.selectOptions(
      canvas.getByLabelText('Server default'),
      'deny'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: /Save policies/ })
    );
    await expect(api.post).toHaveBeenLastCalledWith('/mcp-servers', {
      action: 'save',
      reviewedRevision: JSON.stringify(edited),
      server: { ...edited, policy: 'deny' },
    });
  },
};
