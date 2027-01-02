import { expect, userEvent, within, fn } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { useListActions } from '../../lib/list-actions.mjs';
import { BulkActionBar } from '../bulk-action-bar.mjs';
import { ConfirmHost } from '../dialog.mjs';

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
/** @type {StoryObj<typeof BulkActionBar>} */
export const JoinedActions = {
  args: { total: 1 },
  play: async ({ canvas }) => {
    const toggle = canvas.getByRole('button', { name: 'Actions' });
    const style = getComputedStyle(toggle);
    await expect(style.borderInlineStartWidth).toBe('1px');
    await userEvent.tab();
    if (matchMedia('(width <= 46rem)').matches) {
      await expect(
        canvas.queryByRole('button', { name: 'Re-run (1)' })
      ).toBeNull();
      await expect(style.borderStartStartRadius).toBe(
        style.borderStartEndRadius
      );
    } else {
      const action = canvas.getByRole('button', { name: 'Re-run (1)' });
      await expect(action).toBeVisible();
      await expect(action).toHaveFocus();
      await expect(getComputedStyle(action).borderStartEndRadius).toBe('0px');
      await expect(getComputedStyle(action).borderInlineEndWidth).toBe('0px');
      await expect(style.borderStartStartRadius).toBe('0px');
      await expect(style.borderInlineStartColor).not.toBe(
        style.borderInlineEndColor
      );
      await expect(action.getBoundingClientRect().right).toBe(
        toggle.getBoundingClientRect().left
      );
      await userEvent.tab();
    }
    await expect(toggle).toHaveFocus();
    await expect(
      getComputedStyle(/** @type {HTMLElement} */ (toggle.parentElement))
        .outlineStyle
    ).toBe('solid');
  },
};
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

const PROJECTS = [
  { id: 'p_web', name: 'web' },
  { id: 'p_api', name: 'api' },
];

/** @returns {ReturnType<typeof html>} A list with one bulk action that asks */
const ListThatAsks = () => {
  const { bar, check } = useListActions(PROJECTS, [
    {
      label: 'Use defaults',
      icon: 'undo',
      noun: 'project',
      confirmVerb: 'Use defaults for',
      confirm: 'Each selected project uses the defaults.',
      apply: async () => {},
    },
  ]);
  return html`${bar}
    <ul>
      ${PROJECTS.map(row => html`<li>${check(row)} ${row.name}</li>`)}
    </ul>
    <${ConfirmHost} />`;
};

/** The question before a bulk action reads as a sentence, for one and more.
 * @type {StoryObj<typeof BulkActionBar>} */
export const Question = {
  render: () => html`<${ListThatAsks} />`,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    for (const [name, title] of [
      ['web', 'Use defaults for selected project?'],
      ['api', 'Use defaults for 2 selected projects?'],
    ]) {
      await userEvent.click(
        canvas.getByRole('checkbox', { name: new RegExp(name) })
      );
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(
        canvas.getByRole('menuitem', { name: /^Use defaults/ })
      );
      const asked = await canvas.findByRole('dialog');
      await expect(asked).toHaveAccessibleName(title);
      await userEvent.click(
        within(asked).getByRole('button', { name: 'Cancel' })
      );
    }
  },
};
