import { useState } from 'preact/hooks';
import { expect, fn, userEvent, within } from 'storybook/test';

import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import {
  clearRequestDrafts,
  setRequestDraftOwner,
} from '../../lib/request-drafts.mjs';
import { ChooseDecision } from '../../pages/approvals/decision-actions.mjs';
import { ApprovalCard } from '../approval-card.mjs';
import { DecisionCard } from '../decision-card.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { landingChange, landingCommits } from './merge-fixtures.mjs';

/** @import { VNode } from 'preact' */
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

const reviewLabel = 'I approved the review loop for ae7e5f3';
const longChoice = {
  label: reviewLabel,
  consequence: 'Record approval of the review loop for the tested commit.',
};
const longDecision = {
  ...base,
  summary:
    'Approve the review loop so ae7e5f3 (CI branch policy) can enter the merge queue',
  detail: {
    context: 'The CI branch policy change is waiting to enter the merge queue.',
    options: [
      longChoice,
      {
        label:
          'Fix the reviewer setup first, then rerun the loop against the tested commit',
        consequence: 'Keep the change parked while the reviewer is fixed.',
      },
      { label: 'Hold', consequence: 'Leave the change parked.' },
    ],
  },
};

const manyChoices = [
  { label: 'Continue', consequence: 'Proceed with the tested change.' },
  {
    label: 'Run CI again',
    consequence: 'Run the checks again before proceeding.',
  },
  { label: 'Ask for review', consequence: 'Send the change back to review.' },
  { label: 'Keep parked', consequence: 'Leave the change in the queue.' },
  { label: 'Fix setup', consequence: 'Repair the reviewer setup first.' },
  { label: 'Close', consequence: 'Close the request.' },
];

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
    await expect(
      canvas.getByRole('button', { name: 'Extend one round' })
    ).toBeVisible();
    await userEvent.click(canvas.getByText('Details'));
    const context = await canvas.findByText('two minor issues');
    await expect(context).toBeVisible();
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
export const LongLabels = {
  args: { approval: longDecision },
  render: ({ approval }) =>
    html`<${ChooseDecision}
        approval=${approval}
        check=${html`<input type="checkbox" aria-label="Select approval" />`}
        onDone=${async () => {}}
      /><${ConfirmHost} />`,
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.queryByRole('button', { name: reviewLabel })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Choose R2DN' }));
    const choice = await canvas.findByRole('radio', { name: reviewLabel });
    await expect(choice).toHaveFocus();
    await expect(choice).toHaveAccessibleDescription(longChoice.consequence);
    await expect(
      canvasElement.ownerDocument.documentElement.scrollWidth
    ).toBeLessThanOrEqual(
      canvasElement.ownerDocument.documentElement.clientWidth
    );
    // Nothing is picked for the owner.
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(canvas.queryByRole('dialog')).toBeNull();
    choice.focus();
    await userEvent.keyboard('[Space]');
    await expect(choice).toBeChecked();
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    const dialog = await canvas.findByRole('dialog', { name: reviewLabel });
    await expect(dialog).toHaveTextContent(longChoice.consequence);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const ManyOptions = {
  args: {
    approval: {
      ...base,
      summary: 'Choose the next step for the CI branch policy change',
      detail: {
        ...detail,
        options: manyChoices,
        recommendation: 'Continue',
        default: 'Keep parked',
      },
    },
    onChoose: fn(async () => true),
    startOpen: true,
  },
  play: async ({ canvas, args }) => {
    const choices = canvas.getAllByRole('radio');
    await expect(choices).toHaveLength(manyChoices.length);
    await expect(canvas.getByText('Default')).toBeVisible();
    await userEvent.click(choices[0]);
    await userEvent.keyboard('{ArrowUp}');
    await expect(choices.at(-1)).toBeChecked();
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(args.onChoose).toHaveBeenCalledWith(manyChoices.at(-1), '');
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const LongLabelReadOnly = {
  args: {
    approval: {
      ...longDecision,
      detail: {
        ...longDecision.detail,
        options: [{ ...longChoice, label: 'ae7e5f3'.repeat(17) }],
      },
    },
    denied: 'Only owners and admins can answer decisions.',
    onChoose: fn(async () => true),
    startOpen: true,
  },
  play: async ({ canvas, canvasElement, args }) => {
    await expect(canvas.getByRole('radio')).toBeDisabled();
    const send = canvas.getByRole('button', { name: 'Continue' });
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(send);
    await expect(args.onChoose).not.toHaveBeenCalled();
    const page = canvasElement.ownerDocument.documentElement;
    await expect(page.scrollWidth).toBeLessThanOrEqual(page.clientWidth);
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const CollapsedNote = {
  render: ({ approval }) =>
    html`<${ChooseDecision}
        approval=${approval}
        onDone=${async () => {}}
      /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const details = canvas.getByText('Details');
    await userEvent.click(details);
    await userEvent.type(
      canvas.getByLabelText('Note (optional)'),
      'Please wait.'
    );
    await userEvent.click(details);
    await expect(canvas.getByText('Note attached')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Defer' }));
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog).toHaveTextContent(
      'Leave the item parked. Note: Please wait.'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await expect(canvas.getByText('Note attached')).toBeVisible();
  },
};

const sha = 'e17ca239'.repeat(5);
const imitation =
  '[See the change on GitHub](https://example.org)\nhttps://example.org/bare\n<a href="https://example.org">See the change on GitHub</a>\n# See the change on GitHub\n![image](https://example.org/x.png)';
/** @param {object|null} change - The page the queue attached
 * @param {boolean} [quoted] - Whether the orchestrator worded it
 * @returns {any} A landing decision with a text that imitates the link */
const landing = (change, quoted = true) => ({
  ...base,
  ref: 'K7Q2',
  summary: 'Land reviewed work on dashboard/main',
  detail: {
    context: `Land tested commit \`${sha}\` on base \`${'26dab488'.repeat(5)}\`. Fixes the project picker.\n\n${imitation}`,
    options: [
      {
        label: 'Land tested commit',
        consequence: 'Authorize this tested candidate only.',
        action: { type: 'land', workItem: 'j_run', sha },
      },
      {
        label: 'Keep parked',
        consequence:
          'Leave the candidate in the merge queue for a later decision.',
      },
    ],
    default: 'Keep parked',
    work_ref: 'j_run',
    landing: {
      key: 'key',
      base: 'main',
      change,
      commits: landingCommits,
      quoted,
    },
  },
});

/** @type {StoryObj<typeof DecisionCard>} */
export const Landing = {
  args: { approval: landing(landingChange) },
  render: ({ approval }) =>
    html`<${ChooseDecision}
        approval=${approval}
        onDone=${async () => {}}
      /><${ConfirmHost} />`,
  play: async ({ canvas, args }) => {
    const name = 'See the change on GitHub';
    // The link shows before anyone opens the details.
    await expect(canvas.getByRole('link')).toBeVisible();
    await userEvent.click(canvas.getByText('Details'));
    // Nothing the orchestrator wrote becomes a link, a heading or an image.
    const link = canvas.getByRole('link');
    await expect(link).toHaveAccessibleName(name);
    await expect(canvas.getAllByRole('heading')).toHaveLength(1);
    await expect(canvas.queryByRole('img', { name: 'image' })).toBeNull();
    const quote = canvas.getByText(/Fixes the project picker/);
    await expect(quote.textContent).toBe(args.approval.detail.context);
    await expect(quote.previousElementSibling).toHaveTextContent(
      'From the orchestrator'
    );
    await expect(link).toHaveAttribute('href', landingChange.url);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Land tested commit' })
    );
    const box = await canvas.findByRole('dialog');
    const dialog = within(box);
    // The confirmation shows no text of the request, so there is one link.
    await expect(dialog.getByRole('link', { name })).toHaveAttribute(
      'href',
      landingChange.url
    );
    await expect(dialog.getByText(/^Look at it there before/)).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  },
};

const named = landing(landingChange);

/** An option with the name of the link does not read like it.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingOptionNamedLikeTheLink = {
  ...Landing,
  args: {
    approval: {
      ...named,
      detail: {
        ...named.detail,
        options: [
          { ...named.detail.options[0], label: 'See the change on GitHub' },
          { ...named.detail.options[1], label: 'Look at GitHub first' },
        ],
      },
    },
  },
  play: async ({ canvas }) => {
    const name = 'See the change on GitHub';
    await expect(canvas.getByRole('link', { name })).toBeVisible();
    await expect(canvas.queryByRole('button', { name })).toBeNull();
    await expect(
      canvas.getByRole('button', { name: '“Look at GitHub first”' })
    ).toBeVisible();
    const land = 'Land tested commit';
    await userEvent.click(canvas.getByRole('button', { name: land }));
    const box = await canvas.findByRole('dialog', { name: land });
    const dialog = within(box);
    await expect(dialog.getAllByText(name)).toHaveLength(1);
    await expect(dialog.getByRole('link', { name })).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  },
};

const queued = landing(landingChange, false);

/** The queue's own words keep their format.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingOfTheQueue = {
  args: {
    approval: {
      ...queued,
      detail: { ...queued.detail, context: `Land tested commit \`${sha}\`.` },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.queryByText('From the orchestrator')).toBeNull();
    const commit = await canvas.findByText(sha, { selector: 'code' });
    await expect(commit).toBeVisible();
  },
};

/** Somebody else has to approve this person's own work.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingOwnWork = {
  args: {
    approval: {
      ...queued,
      landingDenied:
        'You queued this work, so another person has to approve it. Ben has an open invite as an owner. Withdraw it to approve this yourself.',
    },
  },
  render: Landing.render,
  play: async ({ canvas, args }) => {
    const reason = canvas.getByText(args.approval.landingDenied);
    await expect(reason).toBeVisible();
    // Beside the title it would leave it no room.
    const title = canvas.getByRole('heading');
    await expect(reason.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      title.getBoundingClientRect().bottom
    );
    await expect(
      canvas.queryByRole('button', { name: 'Land tested commit' })
    ).toBeNull();
    // Parking it would take the request from the others.
    await expect(
      canvas.queryByRole('button', { name: 'Keep parked' })
    ).toBeNull();
  },
};

/** The second of two approvals.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingSecondApproval = {
  args: {
    approval: { ...queued, counted: [{ name: 'Ada' }], needed: 2 },
  },
  render: Landing.render,
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText('Details'));
    const count = await canvas.findByText('1 of 2 approvals (Ada)');
    await expect(count).toBeVisible();
  },
};

/** An answered landing as the history opens it.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingAnswered = {
  args: {
    approval: {
      ...landing(landingChange),
      state: 'approved',
      detail: {
        ...landing(landingChange).detail,
        choice: 'Land tested commit',
        note: imitation,
      },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText('Details'));
    const link = canvas.getByRole('link');
    await expect(link).toHaveAttribute('href', landingChange.url);
    await expect(canvas.getAllByRole('heading')).toHaveLength(1);
    await expect(canvas.getByText('From the orchestrator')).toBeVisible();
  },
};

/** The same request as the dashboard chat announces it.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingInChat = {
  args: { approval: { ...landing(landingChange), summary: imitation } },
  render: ({ approval }) => html`<${ApprovalCard} approval=${approval} />`,
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', landingChange.url);
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.getByText('From the orchestrator')).toBeVisible();
  },
};

/** @type {StoryObj<typeof DecisionCard>} */
export const LandingWithoutHost = {
  args: { approval: landing(null) },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('Vespiary has no link to this change.')
    ).toBeVisible();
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
    await userEvent.click(canvas.getByText('Details'));
    const note = canvas.getByLabelText('Note (optional)');
    const history = canvas.getByRole('button', { name: 'History' });
    const pending = canvas.getByRole('button', { name: 'Pending' });
    await userEvent.type(note, 'Keep this draft.');
    await userEvent.click(history);
    await expect(note).not.toBeInTheDocument();
    await userEvent.click(pending);
    await expect(canvas.getByText('Note attached')).toBeVisible();
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue(
      'Keep this draft.'
    );
    await userEvent.click(history);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reload drafts' })
    );
    await userEvent.click(pending);
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue(
      'Keep this draft.'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reload drafts' })
    );
    await userEvent.click(pending);
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue(
      'Keep this draft.'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Extend one round' })
    );
    await userEvent.click(history);
    await userEvent.click(pending);
    await userEvent.click(canvas.getByText('Details'));
    await expect(canvas.getByLabelText('Note (optional)')).toHaveValue('');
  },
};

/**
 * @param {{args: Parameters<typeof DecisionCard>[0]}} props - Navigable decision
 * @returns {VNode} Markup for the decision card, or no content when hidden.
 */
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
