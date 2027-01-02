import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { ApprovalsPage } from '../../pages/approvals.mjs';
import { PendingView } from '../../pages/approvals/pending.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { expectCardGaps, expectPagePadding, main } from './card-spacing.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const ownWork = 'You queued this work, so another person has to approve it.';

/**
 * The kind and detail of one approval for a story.
 *
 * @param {Record<string, any>} parameters - Story parameters
 * @param {number} i - Position in the list
 * @returns {{ kind: string; landingDenied?: string | undefined; detail: { context: string; options: ({ label: string; consequence: string; action: { type: string; workItem: string; sha: string; }; } | { action?: undefined; label: string; consequence: string; })[]; landing: { key: string; base: string; change: null; quoted: boolean; }; choices?: undefined; }; requesterPersonId?: undefined; } | { kind: string; detail: { landing?: undefined; context?: undefined; options?: undefined; choices?: undefined; }; requesterPersonId: string; } | { requesterPersonId?: undefined; kind: string; detail: { landing?: undefined; context: string; options: ({ label: string; consequence: string; action: { type: string; commands: string[][]; }; } | { action?: undefined; label: string; consequence: string; })[]; choices?: undefined; }; } | { requesterPersonId?: undefined; kind: string; detail: { landing?: undefined; context: string; options: ({ label: string; consequence: string; action: { type: string; }; } | { action?: undefined; label: string; consequence: string; })[]; choices?: undefined; }; } | { requesterPersonId?: undefined; kind: string; detail: { landing?: undefined; context?: undefined; options?: undefined; choices: string[]; }; } | { requesterPersonId?: undefined; kind: string; detail: { landing?: undefined; context?: undefined; options?: undefined; choices?: undefined; }; }} The own work.
 */
const approvalShape = (
  { review, questions, upgrades, checks, landings },
  i
) => {
  if (landings) {
    return {
      kind: 'orchestrator.decision',
      ...(i < landings && { landingDenied: ownWork }),
      detail: {
        context: 'Land the tested commit.',
        options: [
          {
            label: 'Land tested commit',
            consequence: 'Authorize this tested candidate only.',
            action: { type: 'land', workItem: `j_${i}`, sha: 'a'.repeat(40) },
          },
          { label: 'Keep parked', consequence: 'Decide later.' },
        ],
        landing: { key: `${i}`, base: 'main', change: null, quoted: false },
      },
    };
  }
  if (upgrades) {
    return {
      kind: 'updates.system',
      detail: {},
      requesterPersonId: i ? 'person_other' : 'person_story',
    };
  }
  if (checks) {
    return {
      kind: 'orchestrator.decision',
      detail: {
        context: 'An agent asks to run these commands before every commit.',
        options: [
          {
            label: 'Add checks',
            consequence: 'Every job has to pass them.',
            action: { type: 'add_checks', commands: [['npm', 'test']] },
          },
          { label: 'No', consequence: 'Nothing changes.' },
        ],
      },
    };
  }
  if (questions) {
    return {
      kind: 'orchestrator.decision',
      detail: {
        context: 'Confirm the next step.',
        options: [
          {
            label: 'Ask',
            consequence: 'Ask for details',
            action: { type: 'request_clarification' },
          },
          { label: `Only ${i}`, consequence: 'Proceed' },
        ],
      },
    };
  }
  if (review) {
    return {
      kind: 'approval',
      detail: { choices: ['another', 'three', 'sweep', 'cancel'] },
    };
  }
  return { kind: 'deploy', detail: {} };
};

/** @type {Meta<typeof PendingView>} */
export default {
  title: 'Pages/ApprovalsPending',
  component: PendingView,
  render: () => html`<${PendingView} /><${ConfirmHost} />`,
  beforeEach: ({ parameters }) => {
    const real = globalThis.fetch;
    let approvals = Array.from(
      { length: parameters.pendingCount ?? 40 },
      (_, i) => ({
        id: `ap_${i}`,
        ref: `A${100 + i}`,
        ...approvalShape(parameters, i),
        ...(parameters.may && { may: parameters.may[i] }),
        summary: parameters.summary ?? `Deploy release ${i}`,
        state: 'pending',
        requestedBy: 'token:orch',
        createdAt: Date.now() - 60000,
        expiresAt: Date.now() + 3600000,
      })
    );
    let failures = parameters.failures ?? 0;
    globalThis.fetch = async input => {
      const { pathname, searchParams } = new URL(String(input), location.href);
      if (pathname.endsWith('/approvals/bulk-decide')) {
        if (failures) {
          failures -= 1;
          return Response.json(
            { error: { code: 'E_INTERNAL', message: 'Unavailable' } },
            { status: 500 }
          );
        }
        approvals = approvals.filter(item => item.ref !== 'A100');
        return Response.json({
          decided: ['A100'],
          skipped: [{ id: 'ap_1', reason: 'Already decided' }],
        });
      }
      if (pathname.endsWith('/approvals/A120/deny')) {
        approvals = approvals.filter(item => item.ref !== 'A120');
        return Response.json({});
      }
      if (pathname.endsWith('/approvals')) {
        const start =
          approvals.findIndex(item => item.id === searchParams.get('before')) +
          1;
        return Response.json({ approvals: approvals.slice(start, start + 50) });
      }
      if (/\/(projects|nodes)$/.test(pathname)) {
        return Response.json({ projects: [], nodes: [] });
      }
      return real(input);
    };
    return () => {
      globalThis.fetch = real;
    };
  },
};

/** @type {StoryObj<typeof PendingView>} */
export const KeepPosition = {
  play: async ({ canvas }) => {
    const deny = await canvas.findByRole('button', { name: 'Deny A120' });
    deny.scrollIntoView({ block: 'center' });
    const position = window.scrollY;
    await expect(position).toBeGreaterThan(0);
    await userEvent.click(deny);
    const dialog = await canvas.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Deny' }));
    const next = canvas
      .getByRole('button', { name: 'Deny A121' })
      .closest('article');
    await waitFor(() =>
      expect(next?.contains(document.activeElement)).toBe(true)
    );
    await expect(window.scrollY).toBe(position);
  },
};

/** @param {number} pendingCount - Matches before the decision
 * @returns {StoryObj<typeof PendingView>} */
const selectAllThenDeny = pendingCount => ({
  parameters: { pendingCount },
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    const first = await canvas.findByLabelText('Select deploy A100');
    await userEvent.click(first);
    const all = canvas.queryByRole('button', { name: /Select all/ });
    if (!all) {
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    }
    await userEvent.click(
      all ?? canvas.getByRole('menuitem', { name: /Select all/ })
    );
    await canvas.findByText(`${pendingCount} selected`);
    await userEvent.click(canvas.getByRole('button', { name: 'Deny A120' }));
    const dialog = await canvas.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Deny' }));
    await canvas.findByText(`${pendingCount - 1} selected`);
    await expect(canvas.queryByLabelText('Select deploy A120')).toBeNull();
    await expect(canvas.getByLabelText('Select deploy A100')).toBeChecked();

    const download = spyOn(
      HTMLAnchorElement.prototype,
      'click'
    ).mockImplementation(() => {});
    const urls = spyOn(URL, 'createObjectURL');
    try {
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(canvas.getByRole('menuitem', { name: /Export/ }));
      const blob = /** @type {Blob} */ (urls.mock.calls[0][0]);
      const json = await blob.text();
      const rows = JSON.parse(json);
      await expect(rows).toHaveLength(pendingCount - 1);
      await expect(rows).toContainEqual(
        expect.objectContaining({ id: `ap_${pendingCount - 1}` })
      );
      await expect(rows).not.toContainEqual(
        expect.objectContaining({ id: 'ap_20' })
      );
    } finally {
      urls.mockRestore();
      download.mockRestore();
    }
  },
});

export const SelectAllThenDeny = selectAllThenDeny(50);
export const SelectAllThenDenyAcrossPages = selectAllThenDeny(51);
export const SelectAllThenDenyWithOffPageSelection = selectAllThenDeny(52);

/** @type {StoryObj<typeof PendingView>} */
export const CardSpacing = {
  parameters: { pendingCount: 3 },
  decorators: [main],
  render: () => html`<${ApprovalsPage} />`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('button', { name: 'Deny A102' });
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    const cards = [...canvasElement.querySelectorAll('.approvals .card')];
    await expect(cards).toHaveLength(3);
    const first = within(/** @type {HTMLElement} */ (cards[0])).getByRole(
      'checkbox',
      { name: 'Select deploy A100' }
    );
    await expect(first).toBeVisible();
    // Nothing between the choice and the decision takes a Tab stop.
    first.focus();
    await userEvent.tab();
    await expect(
      canvas.getByRole('button', { name: 'Approve A100' })
    ).toHaveFocus();
    await expect(canvasElement.querySelector('.paging-footer')).toBeNull();
    await expect(cards[0].scrollWidth).toBeLessThanOrEqual(
      cards[0].clientWidth + 1
    );
    await userEvent.click(canvas.getByLabelText('Select page'));
    await canvas.findByText('3 selected');
    await expect(first).toBeChecked();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Clear selection' })
    );
    await expect(canvas.queryByLabelText('Select deploy A100')).toBeNull();
    await expectCardGaps(cards, 2);
    await expectPagePadding(cards[2]);
  },
};

/** @type {StoryObj<typeof PendingView>} */
export const CancelLoop = {
  parameters: { pendingCount: 1, review: true },
  decorators: [main],
  play: async ({ canvas }) => {
    const others = await canvas.findByRole('button', { name: 'Other answers' });
    const card = canvas.getByRole('article');
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
    await userEvent.click(others);
    const cancel = canvas.getByRole('button', { name: 'Cancel loop' });
    await userEvent.click(cancel);
    const dialog = await canvas.findByRole('dialog', {
      name: 'Deny A100?',
    });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await expect(cancel).toBeEnabled();
    await expect(canvas.queryByRole('dialog')).toBeNull();
  },
};

/**
 * The page sends an approval as it is, an owner's own upgrade too: the server
 * asks for the passkey when it must, and the API client then prompts.
 *
 * @type {StoryObj<typeof PendingView>}
 */
export const OwnUpgrade = {
  parameters: { pendingCount: 2, upgrades: true },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockImplementation(async () => ({}));
    /** @param {string} ref - Request to approve */
    const approve = async ref => {
      const button = await canvas.findByRole('button', {
        name: `Approve ${ref}`,
      });
      await userEvent.click(button);
      const dialog = await canvas.findByRole('dialog', {
        name: `Approve ${ref}?`,
      });
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Approve' })
      );
      await waitFor(() => expect(button).toBeEnabled());
    };
    try {
      await approve('A100');
      await approve('A101');
      await expect(post.mock.calls.map(([path]) => path)).toEqual([
        '/approvals/A100/approve',
        '/approvals/A101/approve',
      ]);
    } finally {
      post.mockRestore();
    }
  },
};

/**
 * A selection is sent with no sign-in of its own: the server asks for the
 * passkey when the last confirmation is too old.
 *
 * @type {StoryObj<typeof PendingView>}
 */
export const ApproveSelected = {
  parameters: { pendingCount: 2 },
  play: async ({ canvas }) => {
    const post = spyOn(api, 'post').mockImplementation(async () => ({
      approved: ['A100', 'A101'],
      skipped: [],
    }));
    try {
      const select = await canvas.findByRole('button', { name: 'Select' });
      await userEvent.click(select);
      const first = await canvas.findByLabelText('Select deploy A100');
      await userEvent.click(first);
      await userEvent.click(canvas.getByLabelText('Select deploy A101'));
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(
        canvas.getByRole('menuitem', { name: /Approve selected/ })
      );
      const dialog = await canvas.findByRole('alertdialog');
      await userEvent.click(
        within(dialog).getByRole('button', { name: /· 2 requests/ })
      );
      await waitFor(() => expect(post).toHaveBeenCalled());
      await expect(post.mock.calls.map(([path]) => path)).toEqual([
        '/approvals/bulk-approve',
      ]);
    } finally {
      post.mockRestore();
    }
  },
};

/** @param {ReturnType<typeof within>} results - Queries in the report or page */
async function expectAlreadyDecidedSkipped(results) {
  const reason = await results.findByText('Already decided');
  const row = /** @type {HTMLElement} */ (reason.closest('li'));
  await expect(reason).toBeVisible();
  await expect(within(row).getByText('Skipped')).toBeVisible();
}

/** @type {StoryObj<typeof PendingView>} */
export const RejectSelected = {
  parameters: { pendingCount: 2 },
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    const first = await canvas.findByLabelText('Select deploy A100');
    await userEvent.click(first);
    await userEvent.click(canvas.getByLabelText('Select deploy A101'));
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(
      canvas.getByRole('menuitem', { name: /Reject selected/ })
    );
    const dialog = await canvas.findByRole('alertdialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /· 2 requests/ })
    );
    const report = await canvas.findByRole('region', {
      name: '1 approval decided, 1 skipped',
    });
    const results = within(report);
    await expect(results.getByText('Deploy release 0')).toBeVisible();
    await expectAlreadyDecidedSkipped(results);
    await expect(
      results.getByRole('link', { name: 'Approval request A101' })
    ).toHaveAttribute('href', '#/approvals?ref=A101');
    await waitFor(() =>
      expect(canvas.queryByLabelText('Select deploy A100')).toBeNull()
    );
  },
};

/** @type {StoryObj<typeof PendingView>} */
export const DismissSelected = {
  parameters: { pendingCount: 2, questions: true },
  play: async ({ canvas }) => {
    const select = await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(select);
    const boxes = await canvas.findAllByRole('checkbox', {
      name: /Select .* A10/,
    });
    for (const box of boxes) {
      await userEvent.click(box);
    }
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await userEvent.click(
      canvas.getByRole('menuitem', { name: /Dismiss selected/ })
    );
    const dialog = await canvas.findByRole('alertdialog');
    await expect(dialog).toHaveTextContent('cancelling held jobs');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /· 2 requests/ })
    );
    await expectAlreadyDecidedSkipped(canvas);
  },
};

/** @param {boolean} dismiss - Whether the server lets them close it
 * @returns {Record<string, unknown>} What one without `approve` may do */
const mayOnly = dismiss => ({
  approve: false,
  deny: false,
  cancel: false,
  dismiss,
  options: [],
});

/** @param {boolean[]} dismiss - Per decision, whether the viewer may dismiss it
 * @param {(canvas: ReturnType<typeof within>) => Promise<void>} check - What the
 * selection's menu holds
 * @returns {StoryObj<typeof PendingView>} Both decisions selected by somebody
 * who is no owner */
const selectedByAWriter = (dismiss, check) => ({
  parameters: {
    pendingCount: 2,
    questions: true,
    may: dismiss.map(mayOnly),
    rights: { admin: false, actions: ['ask', 'steer'], projects: null },
  },
  play: async ({ canvas }) => {
    const select = await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(select);
    const boxes = await canvas.findAllByRole('checkbox', {
      name: /Select .* A10/,
    });
    for (const box of boxes) {
      await userEvent.click(box);
    }
    await check(canvas);
  },
});

/** @type {StoryObj<typeof PendingView>} */
export const DismissSelectedWhereAllowed = selectedByAWriter(
  [true, false],
  async canvas => {
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await expect(
      canvas.getByRole('menuitem', { name: /Dismiss selected/ })
    ).toHaveTextContent('1');
  }
);

/** @type {StoryObj<typeof PendingView>} */
export const NoBulkDismissWithoutTheRight = selectedByAWriter(
  [false, false],
  async canvas => {
    await canvas.findByText('2 selected');
    const actions = canvas.queryByRole('button', { name: 'Actions' });
    if (actions) {
      await userEvent.click(actions);
    }
    await expect(
      canvas.queryByRole('menuitem', { name: /Dismiss selected/ })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: /Dismiss selected/ })
    ).toBeNull();
  }
);

/** @type {StoryObj<typeof PendingView>} */
export const SharedOption = {
  parameters: { pendingCount: 2, questions: true },
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    const first = await canvas.findByLabelText(/Select Decision A100/);
    await userEvent.click(first);
    await userEvent.click(canvas.getByLabelText(/Select Decision A101/));
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await expect(canvas.queryByRole('menuitem', { name: /Only/ })).toBeNull();
    await userEvent.click(canvas.getByRole('menuitem', { name: /Ask/ }));
    const box = await canvas.findByRole('dialog', { name: 'Ask' });
    const writing = within(box);
    const send = writing.getByRole('button', { name: 'Continue' });
    await expect(send).toBeDisabled();
    await userEvent.type(
      writing.getByRole('textbox', { name: 'Note' }),
      'When?'
    );
    await userEvent.click(send);
    const dialog = await canvas.findByRole('alertdialog');
    await expect(dialog).toHaveTextContent('Note: When?');
    await userEvent.click(
      within(dialog).getByRole('button', { name: /· 2 requests/ })
    );
    await expectAlreadyDecidedSkipped(canvas);
    await waitFor(() =>
      expect(canvas.queryByLabelText(/Select Decision A100/)).toBeNull()
    );
  },
};

/** @type {StoryObj<typeof PendingView>} */
export const KeepsNoteAfterFailure = {
  parameters: { pendingCount: 2, questions: true, failures: 1 },
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    for (const ref of ['A100', 'A101']) {
      const box = await canvas.findByLabelText(
        new RegExp(`Select Decision ${ref}`)
      );
      await userEvent.click(box);
    }
    /**
     * Open the shared question again for the same selection.
     * @returns {Promise<ReturnType<typeof within>>} Scoped queries for the note's dialog.
     */
    const ask = async () => {
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(canvas.getByRole('menuitem', { name: /Ask/ }));
      const box = await canvas.findByRole('dialog', { name: 'Ask' });
      return within(box);
    };
    const first = await ask();
    await userEvent.type(first.getByRole('textbox'), 'When?');
    await userEvent.click(first.getByRole('button', { name: 'Continue' }));
    const confirm = await canvas.findByRole('alertdialog');
    await userEvent.click(
      within(confirm).getByRole('button', { name: /· 2 requests/ })
    );
    await waitFor(() => expect(canvas.queryByRole('alertdialog')).toBeNull());
    const retry = await ask();
    await expect(retry.getByRole('textbox')).toHaveValue('When?');
    await userEvent.click(retry.getByRole('button', { name: 'Cancel' }));
  },
};

/** @type {StoryObj<typeof PendingView>} */
export const ChecksOnTheirOwnCard = {
  parameters: { pendingCount: 2, checks: true },
  play: async ({ canvas }) => {
    const select = await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(select);
    for (const ref of ['A100', 'A101']) {
      const box = await canvas.findByLabelText(
        new RegExp(`Select Decision ${ref}`)
      );
      await userEvent.click(box);
    }
    await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    await expect(canvas.getByRole('menuitem', { name: 'No 2' })).toBeVisible();
    await expect(
      canvas.queryByRole('menuitem', { name: /Add checks/ })
    ).toBeNull();
  },
};

/** @param {number} own - How many of two landings are this person's own work
 * @param {(canvas:any)=>Promise<void>} check - With both selected
 * @returns {StoryObj<typeof PendingView>} Both landings selected */
const landings = (own, check) => ({
  parameters: { pendingCount: 2, landings: own },
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    for (const ref of ['A100', 'A101']) {
      const box = await canvas.findByLabelText(
        new RegExp(`Select Decision ${ref}`)
      );
      await userEvent.click(box);
    }
    await check(canvas);
  },
});

export const LandOthersOnly = landings(1, async canvas => {
  await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
  await expect(
    canvas.queryByRole('menuitem', { name: /Approve selected/ })
  ).toBeNull();
  const land = canvas.getByRole('menuitem', { name: 'Land tested commit 1' });
  await expect(land.querySelectorAll('svg path')).toHaveLength(2);
  await userEvent.click(land);
  const dialog = await canvas.findByRole('alertdialog', {
    name: 'Land tested commit?',
  });
  await expect(within(dialog).queryByText('A100')).toBeNull();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
});

export const LandOwnWorkOnly = landings(2, async canvas => {
  await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
  await expect(
    canvas.queryByRole('menuitem', { name: /Approve|Land|Keep/ })
  ).toBeNull();
  await expect(canvas.getAllByText(ownWork)).toHaveLength(2);
});

/** @param {Element} row - A request
 * @returns {string[]} Its answers in the main button's colour */
const mainAnswers = row =>
  Array.from(
    row.querySelectorAll('.approval-actions .primary'),
    answer => answer.getAttribute('aria-label') ?? ''
  );

/** Every answer is plain in the list. The one request that is open shows its
 * main answer, and opening another closes it.
 * @type {StoryObj<typeof PendingView>} */
export const OneOpen = {
  parameters: { pendingCount: 3 },
  play: async ({ canvas }) => {
    const [first, second] = await canvas.findAllByRole('article');
    const answers = document.querySelectorAll('.approval-actions button');
    await expect(answers).toHaveLength(9);
    for (const answer of answers) {
      await expect(answer).not.toHaveClass('primary');
      await expect(answer).not.toHaveClass('danger');
    }
    // A request without a title says what one approves, as its requester put it.
    await expect(first.querySelector('.approval-quote')).toHaveTextContent(
      /^In the requester’s words\s*Deploy release 0$/
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Details of A100' })
    );
    await expect(mainAnswers(first)).toEqual(['Approve A100']);
    await expect(mainAnswers(second)).toEqual([]);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Details of A101' })
    );
    await expect(mainAnswers(first)).toEqual([]);
    await expect(mainAnswers(second)).toEqual(['Approve A101']);
    await expect(
      canvas.getByRole('button', { name: 'Details of A100' })
    ).toHaveAttribute('aria-expanded', 'false');
  },
};

/** One can judge a request by its summary without opening it.
 * @type {StoryObj<typeof PendingView>} */
export const ApproveShowsSummary = {
  parameters: { pendingCount: 1 },
  play: async ({ canvas }) => {
    const approve = await canvas.findByRole('button', { name: 'Approve A100' });
    await userEvent.click(approve);
    const box = await canvas.findByRole('dialog');
    const dialog = within(box);
    const summary = await dialog.findByText('Deploy release 0');
    await expect(summary).toBeVisible();
    await expect(dialog.getByText('In the requester’s words')).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  },
};

/** A long summary leaves the title and the buttons in view.
 * @type {StoryObj<typeof PendingView>} */
export const LongSummaryInDialog = {
  parameters: {
    pendingCount: 1,
    summary: 'A line of the plan.\n\n'.repeat(90),
  },
  play: async ({ canvas }) => {
    for (const name of ['Approve', 'Deny']) {
      const answer = await canvas.findByRole('button', {
        name: `${name} A100`,
      });
      await userEvent.click(answer);
      const box = await canvas.findByRole('dialog');
      const dialog = within(box);
      const more = await dialog.findByRole('button', { name: 'Show more' });
      await expect(more).toBeVisible();
      await expect(box.scrollHeight).toBeLessThanOrEqual(box.clientHeight + 1);
      await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(canvas.queryByRole('dialog')).toBeNull());
    }
  },
};

/** A wider coloured edge does not move the words.
 * @type {StoryObj<typeof PendingView>} */
export const TitlesLineUp = {
  parameters: { pendingCount: 1, questions: false },
  render: () => html`<${PendingView} /><${ConfirmHost} />`,
  play: async ({ canvas }) => {
    const row = await canvas.findByRole('article');
    const title = row.querySelector('h3');
    const left = title?.getBoundingClientRect().left;
    row.classList.add('risk-danger');
    await expect(title?.getBoundingClientRect().left).toBeCloseTo(left ?? 0, 0);
    row.classList.remove('risk-danger');
  },
};
