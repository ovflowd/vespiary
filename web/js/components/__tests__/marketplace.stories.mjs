import { fn } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { IntegrationDetail } from '../../pages/integrations/catalogue-detail.mjs';
import { Marketplace, MarketplaceDetail, Results } from '../marketplace.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const kind = {
  kind: 'codex',
  group: 'agent',
  label: 'OpenAI Codex',
  signIn: true,
  add: 'vespiary accounts add codex --cli-login --login',
};

/** @type {Meta<typeof Marketplace>} */
export default {
  title: 'Data/Marketplace',
  component: Marketplace,
  subcomponents: { MarketplaceDetail, Results },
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
        connections=${[{ name: 'Work', status: 'ready', removable: true }]}
        reload=${fn()}
        onAdd=${fn()}
      />
    </div>`,
};
