import { expect, spyOn, userEvent } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { Editor } from '../../pages/memory-dialogs.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Editor>} */
export default {
  title: 'Memory/Editor',
  component: Editor,
  args: {
    projects: [],
    suggestions: ['orchid'],
    admin: true,
    personal: true,
    done: () => {},
    refresh: async () => {},
    close: () => {},
  },
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValue({});
    return () => post.mockRestore();
  },
  play: async ({ args, canvas }) => {
    const title = canvas.getByRole('textbox', { name: 'Title' });
    const body = canvas.getByRole('textbox', { name: 'Reference text' });
    await userEvent.clear(title);
    await userEvent.type(title, 'Orchid care');
    await userEvent.clear(body);
    await userEvent.type(body, 'Water when the roots are dry.');
    const tag = canvas.getByRole('combobox', { name: 'Tags' });
    await userEvent.type(tag, '  orchid  ');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await expect(api.post).toHaveBeenCalledWith(
      '/memories',
      expect.objectContaining({
        action: args.item.id ? 'update' : 'create',
        id: args.item.id,
        tags: [...(args.item.tags ?? []), 'orchid'],
      })
    );
  },
};

/** @type {StoryObj<typeof Editor>} */
export const Create = { args: { item: { scope: 'shared' } } };

/** @type {StoryObj<typeof Editor>} */
export const Edit = {
  args: {
    item: {
      id: 'memory_story',
      scope: 'shared',
      title: 'Plant care',
      body: 'Check the roots.',
      tags: ['plants'],
    },
  },
};
