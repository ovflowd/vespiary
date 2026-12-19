import { Failover } from '../failover.mjs';
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @type {Meta<typeof Failover>} */
export default {
  title: 'Settings/Failover',
  component: Failover,
  parameters: { layout: 'padded' },
};
/** @type {StoryObj<typeof Failover>} */
export const Restricted = {
  args: {
    draft: {
      fallbacks: ['grok:grok-4@high', 'ollama:qwen:8b'],
      allowedProviders: ['codex', 'grok'],
    },
    edit: () => {},
  },
};
