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

/** Picks a choice in the open list.
 * @param {ReturnType<typeof within>} canvas - The story
 * @param {string} name - The choice */
const pick = async (canvas, name) => {
  const choice = await canvas.findByRole('radio', { name });
  await userEvent.click(choice);
};

/** Picks a choice and goes on to write its note.
 * @param {ReturnType<typeof within>} canvas - The story
 * @param {string} name - The choice */
const writeNote = async (canvas, name) => {
  await pick(canvas, name);
  await userEvent.click(
    canvas.getByRole('button', { name: 'More ways to continue' })
  );
  await userEvent.click(
    canvas.getByRole('button', { name: 'Continue with a note' })
  );
};

/** @type {StoryObj<typeof DecisionCard>} */
export const Pending = {
  play: async ({ canvas, args }) => {
    // Even two short choices are in the list, not beside the title.
    await expect(canvas.queryByRole('button', { name: 'Defer' })).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Choose R2DN' }));
    const context = await canvas.findByText('two minor issues');
    await expect(context).toBeVisible();
    await expect(canvas.getByText('Recommended')).toBeVisible();
    // No note box until someone asks for one.
    await expect(canvas.queryByRole('textbox')).toBeNull();
    await pick(canvas, 'Extend one round');
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await expect(args.onChoose).toHaveBeenCalledWith(detail.options[0], '');
    await writeNote(canvas, 'Extend one round');
    const box = await canvas.findByRole('dialog', {
      name: 'Extend one round',
    });
    const dialog = within(box);
    await userEvent.type(
      dialog.getByRole('textbox', { name: 'Note' }),
      'Please proceed.'
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
    await expect(args.onChoose).toHaveBeenLastCalledWith(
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
  play: async ({ canvas, canvasElement, args }) => {
    // What is asked and the choices share a wide card, and stack in a narrow one.
    const asked = canvasElement.querySelector('.disclosure-body');
    const answer = canvas.getByRole('group', { name: 'Choose one' });
    await expect(asked?.contains(answer)).toBe(false);
    const left = /** @type {Element} */ (asked).getBoundingClientRect();
    const right = answer.getBoundingClientRect();
    const card = canvas.getByRole('article').getBoundingClientRect();
    if (card.width >= 800) {
      await expect(right.left).toBeGreaterThanOrEqual(left.right);
    } else if (card.width < 700) {
      await expect(right.top).toBeGreaterThanOrEqual(left.bottom);
    }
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

/** Closing the dialog sends nothing and keeps the draft until the card closes.
 * @type {StoryObj<typeof DecisionCard>} */
export const NoteKeptUntilTheCardCloses = {
  beforeEach: () => {
    setRequestDraftOwner('pe_aaaaaaaaaaaaaaaaaaaaaa');
    return () => clearRequestDrafts();
  },
  args: { approval: { ...base, ref: 'KEPT' } },
  render: ({ approval }) =>
    html`<${ChooseDecision}
        approval=${approval}
        onDone=${async () => {}}
      /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const details = canvas.getByRole('button', { name: /^Details of / });
    await userEvent.click(details);
    await writeNote(canvas, 'Defer');
    let box = await canvas.findByRole('dialog');
    let dialog = within(box);
    await userEvent.type(dialog.getByRole('textbox'), 'Please wait.');
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await expect(canvas.queryByRole('dialog')).toBeNull();
    await writeNote(canvas, 'Defer');
    box = await canvas.findByRole('dialog');
    dialog = within(box);
    await expect(dialog.getByRole('textbox')).toHaveValue('Please wait.');
    await userEvent.click(dialog.getByRole('button', { name: 'Continue' }));
    const confirm = await canvas.findByRole('dialog', { name: 'Defer' });
    await expect(confirm).toHaveTextContent(
      'Leave the item parked. Note: Please wait.'
    );
    await userEvent.click(
      within(confirm).getByRole('button', { name: 'Cancel' })
    );
    await userEvent.click(details);
    await expect(canvas.queryByText('Note attached')).toBeNull();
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
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    // Nothing the orchestrator wrote becomes a link, a heading or an image.
    const link = canvas.getByRole('link');
    await expect(link).toHaveAccessibleName(name);
    await expect(canvas.getAllByRole('heading')).toHaveLength(1);
    await expect(canvas.queryByRole('img', { name: 'image' })).toBeNull();
    const quote = canvas.getByText(/Fixes the project picker/);
    await expect(quote.textContent).toBe(
      args.approval.detail.context.replaceAll('`', '')
    );
    await expect(quote.querySelectorAll('code')).toHaveLength(2);
    await expect(quote.querySelector('a, img, h1')).toBeNull();
    await expect(quote.previousElementSibling).toHaveTextContent(
      'From the orchestrator'
    );
    await expect(link).toHaveAttribute('href', landingChange.url);
    const land = canvas.getByText('Land tested commit', { selector: 'strong' });
    await expect(land.querySelectorAll('svg path')).toHaveLength(2);
    await pick(canvas, 'Land tested commit');
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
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

/** A change to a file that decides the checks is named, the file as code.
 * @type {StoryObj<typeof DecisionCard>} */
export const LandingProtectedFile = {
  render: () =>
    html`<div class="stack">
      <${DecisionCard}
        approval=${{ ...landing(landingChange), changesProtected: { path: '.github/workflows/ci.yml' } }}
        onChoose=${async () => true}
      />
      <${DecisionCard}
        approval=${{ ...landing(landingChange), ref: 'R3EE', changesProtected: { path: null } }}
        onChoose=${async () => true}
      />
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    const [named, unread] = [...canvasElement.querySelectorAll('article')];
    await expect(
      canvas.getAllByText('Security risk', { selector: '.badge' })
    ).toHaveLength(2);
    for (const details of canvas.getAllByText('Details')) {
      await userEvent.click(details);
    }
    await expect(named?.querySelector('.approval-risk code')).toHaveTextContent(
      '.github/workflows/ci.yml'
    );
    await expect(unread?.querySelector('.approval-risk')).toHaveTextContent(
      'Vespiary could not check'
    );
    for (const card of [named, unread]) {
      await expect(card?.scrollWidth).toBeLessThanOrEqual(
        (card?.clientWidth ?? 0) + 1
      );
    }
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
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(
      canvas.getByRole('radio', { name: '“Look at GitHub first”' })
    ).toBeVisible();
    await expect(canvas.queryByRole('radio', { name })).toBeNull();
    const land = 'Land tested commit';
    await pick(canvas, land);
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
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
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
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
      canvas.queryByRole('button', { name: 'Choose K7Q2' })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    // Parking it would take the request from the others.
    const radios = await canvas.findAllByRole('radio');
    for (const radio of radios) {
      await expect(radio).toBeDisabled();
    }
    await expect(canvas.queryByRole('button', { name: 'Continue' })).toBeNull();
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
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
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
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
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
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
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
export const Dismissed = {
  args: { approval: { ...base, state: 'cancelled', dismissed: true } },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Dismissed')).toBeVisible();
  },
};

/** Dismiss stands beside the choices and picks none of them.
 * @type {StoryObj<typeof DecisionCard>} */
export const Dismissible = {
  args: {
    approval: base,
    onChoose: fn(async () => true),
    onDismiss: fn(async () => {}),
  },
  play: async ({ args, canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Dismiss' }));
    await expect(args.onDismiss).toHaveBeenCalled();
    await expect(args.onChoose).not.toHaveBeenCalled();
  },
};

/** What the server says somebody may do with the decision.
 * @param {boolean} dismiss - Close it unanswered
 * @param {string[]} options - The choices that are theirs
 * @returns {Record<string, unknown>} The request as they get it */
const servedTo = (dismiss, options) => ({
  ...base,
  may: { approve: false, deny: false, cancel: false, dismiss, options },
});

/** Dismiss takes no owner: the server offers it to whoever may answer.
 * @type {StoryObj<typeof DecisionCard>} */
export const DismissForWhoeverMayAnswer = {
  parameters: {
    rights: { admin: false, actions: ['ask', 'steer'], projects: null },
  },
  args: { approval: servedTo(true, ['Defer']) },
  render: ({ approval }) =>
    html`<${ChooseDecision}
        approval=${approval}
        onDone=${async () => {}}
        startOpen
      /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('radio', { name: 'Extend one round' })
    ).toBeDisabled();
    await expect(canvas.getByRole('radio', { name: 'Defer' })).toBeEnabled();
    await userEvent.click(canvas.getByRole('button', { name: 'Dismiss' }));
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog).toHaveTextContent('Nothing is approved');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** Whom no choice is for reads them, and gets no Dismiss.
 * @type {StoryObj<typeof DecisionCard>} */
export const NoDismissWithoutTheRight = {
  parameters: {
    rights: { admin: false, actions: ['ask', 'request'], projects: null },
  },
  args: { approval: servedTo(false, []), startOpen: true },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    for (const radio of canvas.getAllByRole('radio')) {
      await expect(radio).toBeDisabled();
    }
    await expect(
      canvas.getByRole('button', { name: 'Continue' })
    ).toHaveAttribute('aria-disabled', 'true');
  },
};

/** Whoever may not land it may still close it, when the server says so.
 * @type {StoryObj<typeof DecisionCard>} */
export const DismissWhereLandingIsRefused = {
  args: {
    approval: {
      ...landing(landingChange),
      landingDenied: 'You approved this already.',
      may: {
        approve: false,
        deny: false,
        cancel: false,
        dismiss: true,
        options: ['Land tested commit', 'Keep parked'],
      },
    },
    onDismiss: fn(async () => {}),
  },
  play: async ({ args, canvas }) => {
    await expect(canvas.queryByRole('button', { name: /^Choose/ })).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Dismiss' }));
    await expect(args.onDismiss).toHaveBeenCalled();
  },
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
