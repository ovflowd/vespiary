import { expect, spyOn } from 'storybook/test';

import { api } from '../../lib/api.mjs';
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

/** Its account was just signed in, and nobody chose a model for it.
 * @type {StoryObj<typeof StateCard>} */
export const StartingOnTheDefault = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({
      models: [],
      defaults: {
        lastRuns: [
          { accountId: 'ac_work', model: 'claude-sonnet-5-6' },
          { accountId: 'ac_personal', model: 'claude-opus-5-6' },
        ],
      },
    });
    return () => get.mockRestore();
  },
  args: {
    state: {
      data: {
        ...data,
        state: 'starting',
        since: NOW,
        model: null,
        idleSec: 0,
        screen: null,
        error: null,
        session: { accountId: 'ac_personal' },
      },
      error: null,
      loading: false,
      reload: async () => {},
    },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Starting')).toBeVisible();
    await expect(canvas.queryByText('Needs you')).toBeNull();
    const model = await canvas.findByText('Default (Opus 5.6)');
    await expect(model).toBeVisible();
    await expect(model.scrollWidth).toBeLessThanOrEqual(model.clientWidth + 1);
  },
};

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
