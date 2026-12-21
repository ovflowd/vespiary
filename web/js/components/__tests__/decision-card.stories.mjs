import { useState } from 'preact/hooks';
import { expect, fn, userEvent, within } from 'storybook/test';

import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import {
  clearRequestDrafts,
  setRequestDraftOwner,
} from '../../lib/request-drafts.mjs';
import { DecisionCard } from '../decision-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const detail = {
  context: 'The current review found **two minor issues**.',
  options: [
    {
      label: 'Extend one round',
      consequence: 'Allow one more review for this work item.',
    },
    { label: 'Defer', consequence: 'Leave the item parked.' },
  ],
  recommendation: 'Extend one round',
  default: 'Defer',
};
const base = {
  ref: 'R2DN',
  summary: 'Review allowance',
  detail,
  kind: DECISION_KIND,
  state: 'pending',
  createdAt: Date.now() - 3_600_000,
  expiresAt: Date.now() + 3_600_000,
};

/** @type {Meta<typeof DecisionCard>} */
export default {
  title: 'Data/DecisionCard',
  component: DecisionCard,
  args: { approval: base, onChoose: fn(async () => true) },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const Pending = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('two minor issues')).toBeVisible();
    await expect(canvas.getByText('Recommended')).toBeVisible();
    await userEvent.type(
      canvas.getByLabelText('Note (optional)'),
      'Please proceed.'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Extend one round' })
    );
    await expect(args.onChoose).toHaveBeenCalledWith(
      detail.options[0],
      'Please proceed.'
    );
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const Detected = {
  args: { approval: { ...base, detail: { ...detail, detected: true } } },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const ReadOnly = {
  args: { denied: 'Only owners and admins can answer decisions.' },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const Answered = {
  args: {
    approval: {
      ...base,
      state: 'approved',
      detail: {
        ...detail,
        choice: 'Extend one round',
        note: 'Please proceed.',
      },
    },
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const Expired = {
  args: {
    approval: {
      ...base,
      state: 'expired',
      detail: { ...detail, choice: 'Defer' },
    },
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const Withdrawn = {
  args: { approval: { ...base, state: 'cancelled' } },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const DeadlinePassed = {
  args: {
    approval: {
      ...base,
      expiresAt: Date.now() - 1000,
      detail: { ...detail, default: null },
    },
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const NoteDraft = {
  beforeEach: () => {
    setRequestDraftOwner('pe_aaaaaaaaaaaaaaaaaaaaaa');
    return () => clearRequestDrafts();
  },
  args: { approval: { ...base, ref: 'NOTE' }, onChoose: fn(async () => true) },
  render: args => html`<${DraftNavigation} args=${args} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const note = canvas.getByLabelText('Note (optional)');
    const history = canvas.getByRole('button', { name: 'History' });
    const pending = canvas.getByRole('button', { name: 'Pending' });
    await userEvent.type(note, 'Keep this draft.');
    await userEvent.click(history);
    await expect(note).not.toBeInTheDocument();
    await userEvent.click(pending);
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue(
      'Keep this draft.'
    );
    await userEvent.click(history);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reload drafts' })
    );
    await userEvent.click(pending);
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue(
      'Keep this draft.'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reload drafts' })
    );
    await userEvent.click(pending);
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue(
      'Keep this draft.'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Extend one round' })
    );
    await userEvent.click(history);
    await userEvent.click(pending);
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue('');
  },
};

/** @param {{args: Parameters<typeof DecisionCard>[0]}} props - Navigable decision */
const DraftNavigation = ({ args }) => {
  const [pending, setPending] = useState(true);
  return html`<div>
    <button type="button" onClick=${() => setPending(true)}>Pending</button>
    <button type="button" onClick=${() => setPending(false)}>History</button>
    <button
      type="button"
      onClick=${() => {
        setRequestDraftOwner(undefined);
        setRequestDraftOwner('pe_aaaaaaaaaaaaaaaaaaaaaa');
      }}
    >
      Reload drafts
    </button>
    ${pending ? html`<${DecisionCard} ...${args} />` : null}
  </div>`;
};
