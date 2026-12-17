import { CliHint } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof CliHint>} */
export default {
  title: 'Feedback/CliHint',
  component: CliHint,
  args: { cli: 'vespiary audit --limit 200' },
};

/** @type {StoryObj<typeof CliHint>} */
export const Default = {};
