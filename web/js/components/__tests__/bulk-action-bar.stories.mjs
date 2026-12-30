import { expect, userEvent, within, fn } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { BulkActionBar } from '../bulk-action-bar.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */
const park = { label: 'Park', icon: 'pause', run: fn() };
const mixed = { ...park, reason: 'Select only queued jobs.' };
const clear = fn();
/** @type {Meta<typeof BulkActionBar>} */
export default {
  title: 'Data/BulkActionBar',
  component: BulkActionBar,
  args: {
    count: 1,
    total: 1714,
    clear,
    selectAll: fn(),
    actions: [{ label: 'Re-run', icon: 'rerun', run: fn() }],
    remove: { description: 'Jobs and their logs will be removed.', run: fn() },
  },
};
export const OneSelected = {};
export const Many = { args: { count: 245 } };
export const AllMatching = { args: { count: 1714 } };
export const MixedStates = {
  args: {
    count: 4,
    remove: undefined,
    actions: [mixed, { label: 'Cancel', icon: 'cancel', run: fn() }],
  },
};
/** @type {StoryObj<typeof BulkActionBar>} */
export const Narrow = {
  render: args =>
    html`<div class="bulk-demo"><${BulkActionBar} ...${args} /></div>`,
};
/** @type {StoryObj<typeof BulkActionBar>} */
export const DisabledItems = {
  args: { actions: [mixed] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await expect(
      canvas.getByRole('menuitem', { name: /Park/ })
    ).toHaveAttribute('aria-disabled', 'true');
  },
};
/** @type {StoryObj<typeof BulkActionBar>} */
export const Keyboard = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    canvas.getByRole('button', { name: 'Actions' }).focus();
    await userEvent.keyboard('{ArrowUp}');
    await expect(
      canvas.getByRole('menuitem', { name: /Delete/ })
    ).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await expect(
      canvas.getByRole('menuitem', { name: /Re-run/ })
    ).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect(canvas.queryByRole('menu')).toBeNull();
    await userEvent.keyboard('{Delete}');
    await expect(canvas.getByRole('dialog')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('radio', { name: 'All matching filters 1,714' })
    );
    const submit = canvas.getByRole('button', { name: 'Delete 1,714 records' });
    await expect(submit).toBeDisabled();
    await userEvent.type(canvas.getByRole('textbox'), '1714');
    await expect(submit).toBeEnabled();
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await userEvent.keyboard('{Escape}');
    await expect(clear).toHaveBeenCalled();
  },
};

const deleted = fn();
/** @type {StoryObj<typeof BulkActionBar>} */
export const Preview = {
  args: {
    count: 2,
    remove: {
      description: 'Job logs and results will be removed.',
      /**
       * Simulate a job excluded by a review.
       * @returns {Promise<{ count: number; expected: string }>} Promise for the 1.
       */
      preview: async () => ({ count: 1, expected: 'reviewed' }),
      run: deleted,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(canvas.getByRole('menuitem', { name: /Delete/ }));
    const button = await canvas.findByRole('button', { name: 'Delete record' });
    await expect(canvas.queryByRole('textbox')).toBeNull();
    await userEvent.click(button);
    await expect(deleted).toHaveBeenCalledWith(false, 'reviewed');
  },
};

/** @type {StoryObj<typeof BulkActionBar>} */
export const SelectionTooLarge = {
  args: {
    count: 1200,
    total: 1714,
    remove: {
      description: 'Job logs and results will be removed.',
      selectedReason:
        'Select up to 1,000 individual jobs or choose all matching.',
      run: fn(),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(canvas.getByRole('menuitem', { name: /Delete/ }));
    const opened = await canvas.findByRole('dialog');
    const dialog = within(opened);
    await expect(
      dialog.getByRole('button', { name: 'Delete 1,200 records' })
    ).toBeDisabled();
    await userEvent.click(
      dialog.getByRole('radio', { name: 'All matching filters 1,714' })
    );
    await userEvent.type(dialog.getByRole('textbox'), '1714');
    await expect(
      dialog.getByRole('button', { name: 'Delete 1,714 records' })
    ).toBeEnabled();
  },
};
