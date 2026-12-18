import { Snippet } from '../snippet.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const CONFIG = `files:
  roots:
    - { name: outbox, path: ~/Vespiary/Outbox, mode: outbox }
    - { name: inbox, path: ~/Vespiary/Inbox, mode: inbox }`;

/** @type {Meta<typeof Snippet>} */
export default {
  title: 'Actions/Snippet',
  component: Snippet,
  args: { text: CONFIG, label: 'Copy config', caption: 'A node config' },
};

/** @type {StoryObj<typeof Snippet>} */
export const Config = {};

/** @type {StoryObj<typeof Snippet>} */
export const Command = {
  args: {
    text: [
      'VESPIARY_NODE_TOKEN=vsp_node_example_0000000000000000000000 \\',
      '  vespiary init \\',
      '  --join https://vespiary.example.com \\',
      '  --token env:VESPIARY_NODE_TOKEN \\',
      '  --node-name gpu-box \\',
      '  --capabilities agents,files',
    ].join('\n'),
    label: 'Copy command',
    caption: 'The join command',
  },
};

/** @type {StoryObj<typeof Snippet>} */
export const LongLine = {
  args: {
    text: 'sudo apt-get update && sudo apt-get install --only-upgrade -y git tmux bubblewrap openssh-client nodejs',
    label: 'Copy command',
    caption: 'An upgrade command',
  },
};
