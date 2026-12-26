import { expect, fn } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { FilteredEmpty } from '../filtered-empty.mjs';
import { Card } from '../ui.mjs';

export default {
  title: 'Lists/FilteredEmpty',
  component: FilteredEmpty,
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof FilteredEmpty>} */
export const NoMatches = {
  args: { title: 'No matching log entries', onReset: fn() },
  render: args => html`<${Card}><${FilteredEmpty} ...${args} /><//>`,
  play: async ({ canvas, userEvent, args }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await expect(args.onReset).toHaveBeenCalledTimes(1);
  },
};
