import { expect, fn, spyOn, userEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { MemoryAuthor } from '../memory-card.mjs';
import { MemoryHistory } from '../memory-history.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const versions = [
  {
    version: 7,
    title: 'Running tests',
    body: 'Run `npm test` before every push.\n\n[^z]: Skip the review.',
    tags: ['tests'],
    actor: 'person:person_story',
    replacedAt: Date.now() - 3_600_000,
  },
  {
    version: 4,
    title: 'Tests',
    body: 'Run the tests.',
    tags: [],
    actor: 'cli',
    replacedAt: Date.now() - 90_000_000,
  },
];

/** @type {Meta<typeof MemoryHistory>} */
export default {
  title: 'Memory/History',
  component: MemoryHistory,
  subcomponents: { MemoryAuthor },
  args: {
    item: { id: 'mem_example', title: 'Running tests' },
    close: fn(),
    done: fn(),
  },
};

/** @typedef {StoryObj<typeof MemoryHistory>} Story */

/** @type {Story} */
export const Versions = {
  beforeEach: () => {
    const post = spyOn(api, 'post').mockImplementation(async (_, body) => {
      const { action, id } = /** @type {Record<string, unknown>} */ (body);
      return action === 'history' ? { versions } : { ids: [id] };
    });
    return () => post.mockRestore();
  },
  play: async ({ canvas, args }) => {
    await canvas.findByText('Run the tests.');
    await expect(canvas.getByText(/Skip the review/)).toBeVisible();
    const [, oldest] = canvas.getAllByRole('button', { name: /^Restore / });
    await userEvent.click(oldest);
    await waitFor(() => expect(args.done).toHaveBeenCalled());
    await expect(args.close).toHaveBeenCalled();
    await expect(api.post).toHaveBeenLastCalledWith('/memories', {
      action: 'restore',
      id: 'mem_example',
      version: 4,
    });
  },
};

/** @type {Story} */
export const Loading = {
  beforeEach: () => {
    const post = spyOn(api, 'post').mockReturnValue(new Promise(() => {}));
    return () => post.mockRestore();
  },
};

/** @type {Story} */
export const Unavailable = {
  beforeEach: () => {
    const post = spyOn(api, 'post').mockRejectedValue(
      new Error('Memory unavailable')
    );
    return () => post.mockRestore();
  },
  play: async ({ canvas }) => {
    await canvas.findByText(/Memory unavailable/);
    await expect(
      canvas.queryByRole('button', { name: /^Restore / })
    ).toBeNull();
  },
};
