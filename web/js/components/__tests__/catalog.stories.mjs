import { html } from '../../lib/html.mjs';
import { listings } from '../../pages/integrations/catalog.mjs';
import { History, Mirror } from '../../pages/integrations/hubs.mjs';
import { Policies } from '../../pages/integrations/policies.mjs';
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
      server=${{ ...items[0], tools: [...items[0].tools, { name: 'write', policy: 'deny' }] }}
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
