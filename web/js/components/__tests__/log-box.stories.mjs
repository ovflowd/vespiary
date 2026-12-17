import { LogBox } from '../log-box.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const OUTPUT = Array.from(
  { length: 60 },
  (_, line) => `[${String(line).padStart(2, '0')}] npm test: ok ${line}`
).join('\n');

const TERMINAL = `╭──────────────────────────────────────────────────────────────╮
│ ✻ Welcome to Claude Code                                     │
╰──────────────────────────────────────────────────────────────╯
> Waiting for messages from chat and the Requests page.`;

/** @type {Meta<typeof LogBox>} */
export default {
  title: 'Data/LogBox',
  component: LogBox,
  args: { label: 'Agent output', text: 'Cloning api…\nInstalling…\nDone.' },
};

/** @type {StoryObj<typeof LogBox>} */
export const Short = {};

/** @type {StoryObj<typeof LogBox>} */
export const Empty = { args: { text: '' } };

/**
 * After a failed load: the error shows above, and the box has no placeholder.
 *
 * @type {StoryObj<typeof LogBox>}
 */
export const Errored = { args: { text: '', empty: '' } };

/** @type {StoryObj<typeof LogBox>} */
export const Tall = { args: { text: OUTPUT, tall: true } };

/** @type {StoryObj<typeof LogBox>} */
export const Terminal = {
  args: {
    label: 'Orchestrator pane (read-only)',
    text: TERMINAL,
    terminal: true,
  },
};

/** @type {StoryObj<typeof LogBox>} */
export const Json = {
  args: {
    label: 'Details of A-12',
    text: JSON.stringify({ branch: 'fix/login', remote: 'origin' }, null, 2),
  },
};
