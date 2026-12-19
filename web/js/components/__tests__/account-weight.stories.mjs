import { expect, fn, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { AccountWeight } from '../account-weight.mjs';
import { Toasts } from '../toasts.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const account = {
  id: 'work',
  label: 'Work',
  provider: 'claude',
  weight: 6,
  autoHeadroom: 50,
};
const accounts = [
  account,
  { ...account, id: 'home', weight: 2, autoHeadroom: 100 },
  { ...account, id: 'limited', weight: 100, autoHeadroom: 0 },
  { ...account, id: 'other', provider: 'codex' },
];

/** @type {Meta<typeof AccountWeight>} */
export default {
  title: 'Forms/AccountWeight',
  component: AccountWeight,
  args: { account, accounts, reload: fn() },
  render: args => html`<${AccountWeight} ...${args} /><${Toasts} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (
        String(input).endsWith('/accounts/work') &&
        init?.method === 'PATCH'
      ) {
        return Response.json({ ...account, ...JSON.parse(String(init.body)) });
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
      toasts.value = [];
    };
  },
};

/** @type {StoryObj<typeof AccountWeight>} */
export const EditAndUndo = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByRole('spinbutton', { name: 'Weight for Work' });
    await expect(canvas.getByRole('status')).toHaveTextContent(
      '60% of Claude Code runs'
    );
    field.focus();
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent('pinned runs only');
    const slider = /** @type {HTMLInputElement} */ (canvas.getByRole('slider'));
    slider.focus();
    slider.value = '0';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    const undo = await canvas.findByRole('button', { name: 'Undo' });
    await expect(field).toHaveValue(0);
    await expect(canvas.getByRole('status')).toHaveTextContent('0%');
    await userEvent.click(undo);
    await expect(field).toHaveValue(6);
    await expect(args.reload).toHaveBeenCalledTimes(2);
  },
};

export const PinnedOnly = { args: { account: { ...account, weight: 0 } } };
export const Limited = { args: { account: { ...account, autoHeadroom: 0 } } };
export const Maximum = { args: { account: { ...account, weight: 100 } } };

/** @type {StoryObj<typeof AccountWeight>} */
export const Saving = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) =>
      init?.method === 'PATCH' ? new Promise(() => {}) : real(input, init);
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByRole('spinbutton');
    await userEvent.clear(field);
    await userEvent.type(field, '12');
    await expect(field).toHaveValue(12);
    field.dispatchEvent(new Event('change', { bubbles: true }));
    await canvas.findByText('Saving…');
    await expect(canvas.getByRole('status')).toHaveTextContent('Saving…');
    await expect(field).toBeDisabled();
  },
};

/** @type {StoryObj<typeof AccountWeight>} */
export const FailedSave = {
  beforeEach: () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (input, init) =>
      init?.method === 'PATCH'
        ? Response.json(
            { error: { message: 'Account unavailable' } },
            { status: 409 }
          )
        : real(input, init);
    return () => {
      globalThis.fetch = real;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByRole('spinbutton');
    await userEvent.clear(field);
    await userEvent.type(field, '10');
    const error = await canvas.findByRole('alert');
    await expect(error).toHaveTextContent('Account unavailable');
    await expect(field).toHaveValue(6);
    await expect(field).toBeEnabled();
  },
};
