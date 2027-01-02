import { expect, spyOn, userEvent, fireEvent, waitFor } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { Editor } from '../../pages/memory/dialogs.mjs';
import { ConfirmHost } from '../dialog.mjs';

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
    await userEvent.type(
      body,
      '## Watering\n\nWater when the roots are dry.\n\nLet the pot drain.'
    );
    await userEvent.click(canvas.getByRole('tab', { name: 'Preview' }));
    const heading = await canvas.findByRole('heading', { name: 'Watering' });
    await expect(heading.closest('.markdown')).toHaveClass('md-compact');
    await userEvent.click(canvas.getByRole('tab', { name: 'Write' }));
    const tag = canvas.getByRole('combobox', { name: 'Tags' });
    await userEvent.type(tag, '  orchid  ');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Undo' })).toBeDisabled()
    );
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

/** @type {StoryObj<typeof Editor>} */
export const LongDocument = {
  args: {
    item: {
      scope: 'shared',
      title: 'Notes',
      body: 'Paragraph.\n\n'.repeat(300),
    },
  },
  render: args => html`<${Editor} ...${args} /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const dialog = canvas.getByRole('dialog');
    const body = canvas.getByRole('textbox', { name: 'Reference text' });
    await expect(dialog).toHaveAttribute('data-size', 'xl');
    await expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    const height = body.clientHeight;
    const fullscreen = canvas.queryByRole('button', { name: 'Fullscreen' });
    if (fullscreen) {
      await userEvent.click(fullscreen);
      await expect(body.clientHeight).toBeGreaterThan(height);
    }
    await userEvent.click(canvas.getByRole('tab', { name: 'Preview' }));
    const panel = canvas.getByRole('tabpanel');
    await expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
    await userEvent.click(canvas.getByRole('tab', { name: 'Write' }));
    await userEvent.clear(body);
    await userEvent.type(body, 'Unsaved');
    // Memory drafts survive closing, so there is nothing to confirm.
    await fireEvent(dialog, new Event('cancel', { cancelable: true }));
    await expect(
      canvas.queryByRole('alertdialog', { name: 'Discard unsaved changes?' })
    ).toBeNull();
    await expect(body).toHaveValue('Unsaved');
  },
};
