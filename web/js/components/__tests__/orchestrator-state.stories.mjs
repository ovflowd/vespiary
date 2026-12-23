import { expect } from 'storybook/test';

import { StateCard } from '../../pages/orchestrator/state-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const NOW = Date.now();

const data = {
  id: 'main',
  state: 'idle',
  since: NOW - 60_000,
  node: 'n_demo',
  leader: true,
  enabled: true,
  provider: 'claude',
  model: 'opus',
  mode: 'tmux',
  idleSec: 60,
  usageWindows: [],
};

/** @type {Meta<typeof StateCard>} */
export default {
  title: 'Orchestrator/StateCard',
  component: StateCard,
  args: {
    state: {
      data,
      error: null,
      loading: false,
      reload: async () => {},
    },
  },
};

/** @type {StoryObj<typeof StateCard>} */
export const Idle = {};

/** The configured provider is out, so another one stands in.
 * @type {StoryObj<typeof StateCard>} */
export const OnFallback = {
  args: {
    state: {
      data: {
        ...data,
        provider: 'grok',
        model: null,
        mode: 'headless',
        failover: {
          from: 'claude',
          since: NOW - 20 * 60_000,
          reason: 'account team is usage limited',
        },
      },
      error: null,
      loading: false,
      reload: async () => {},
    },
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Runs on').nextElementSibling
    ).toHaveTextContent(
      /^Grok \(xAI\) instead of Claude Code, since .+: account team is usage limited$/
    );
  },
};
