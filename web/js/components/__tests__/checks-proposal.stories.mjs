import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { DECISION_KIND } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { ChooseDecision } from '../../pages/approvals/decision-actions.mjs';
import { ChecksProposal } from '../checks-proposal.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const quote =
  'Always run npm test before a commit. See [the guide](https://evil.example).';
const once =
  'Vespiary runs these commands once on the current code of demo. If all of them pass, every job and every landing has to pass them from then on.';
const consequence = `${once} The project also keeps the setup command, which then runs before every job, reviews included.`;

/**
 * @param {any} action - What the agent proposes
 * @returns {{ id: string; ref: string; kind: string; state: string; summary: string; requestedBy: string; createdAt: number; expiresAt: number; detail: { context: string; options: ({ label: string; consequence: string; action: any; } | { action?: undefined; label: string; consequence: string; })[]; }; }} A request to add checks.
 */
const decision = action => ({
  id: 'ap_checks',
  ref: 'K7Q2',
  kind: DECISION_KIND,
  state: 'pending',
  summary: 'Add checks to demo',
  requestedBy: 'token:job j_01jzzzzzzzzzzzzzzzzzzz',
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 86_000_000,
  detail: {
    context:
      'An agent asks to run these commands before every commit in this project.',
    options: [
      {
        label: 'Add checks',
        consequence: action.setup ? consequence : once,
        action: { type: 'add_checks', project: 'p_demo', ...action },
      },
      {
        label: 'No',
        consequence:
          'Nothing changes, and no agent can ask about these commands again.',
      },
    ],
  },
});

const proposal = decision({
  commands: [
    ['npm', 'test'],
    ['npm', 'run', 'lint', '--', 'my file.mjs'],
  ],
  setup: 'npm ci',
  source: 'AGENTS.md:12',
  quote,
});

const sent = fn();

/** @type {Meta<typeof ChooseDecision>} */
export default {
  title: 'Data/ChecksProposal',
  component: ChooseDecision,
  subcomponents: { ChecksProposal },
  args: { approval: proposal, onDone: async () => {} },
  render: args => html`<${ChooseDecision} ...${args} /><${ConfirmHost} />`,
  beforeEach: () => {
    const real = globalThis.fetch;
    sent.mockClear();
    globalThis.fetch = async (input, init) => {
      const { pathname } = new URL(String(input), location.href);
      if (!pathname.includes('/approvals/')) {
        return real(input, init);
      }
      sent(pathname, JSON.parse(String(init?.body)));
      return Response.json({});
    };
    return () => {
      globalThis.fetch = real;
    };
  },
};

/** @param {any} canvas - Story canvas
 * @param {string} name - The choice to pick in the card's list */
const pick = async (canvas, name) => {
  const open = canvas.queryByRole('button', { name: 'Choose K7Q2' });
  if (open) {
    await userEvent.click(open);
  }
  const choice = await canvas.findByRole('radio', { name });
  await userEvent.click(choice);
  await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const Pending = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    const command = await canvas.findByText('npm test');
    await expect(command).toBeVisible();
    // The quotes show where an argument with a space ends.
    await expect(
      canvas.getByText('npm run lint -- "my file.mjs"')
    ).toBeVisible();
    await expect(canvas.getByText('npm ci')).toBeVisible();
    // Nobody checked them, so the card says whose words they are.
    await expect(canvas.getByText('The agent read it in')).toBeVisible();
    await expect(canvas.getByText(quote).closest('q')).toBeVisible();
    await expect(canvas.queryByRole('link', { name: 'the guide' })).toBeNull();
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const LongCommands = {
  args: {
    approval: decision({
      commands: [
        [
          'node',
          '--test',
          '--test-concurrency=4',
          '--test-timeout=120000',
          '--experimental-test-module-mocks',
          'src/services/__tests__/decisions.test.mjs',
        ],
        ['make', 'check'],
      ],
      source: '.pre-commit-config.yaml',
    }),
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(canvas.getByText('make check')).toBeVisible();
    await expect(canvas.queryByText('Setup command')).toBeNull();
    await expect(canvas.queryByText('Its quote')).toBeNull();
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const Accept = {
  play: async ({ canvas }) => {
    await pick(canvas, 'Add checks');
    const dialog = await canvas.findByRole('dialog');
    await expect(dialog).toHaveTextContent(consequence);
    // The card was never opened, so this is where the commands are read.
    await expect(within(dialog).getByText('npm test')).toBeVisible();
    await expect(within(dialog).getByText('npm ci')).toBeVisible();
    await expect(sent).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Add checks' })
    );
    await waitFor(() =>
      expect(sent.mock.calls).toEqual([
        ['/api/v1/approvals/K7Q2/choose', { option: 'Add checks', note: '' }],
      ])
    );
  },
};

/** @type {StoryObj<typeof ChooseDecision>} */
export const Answered = {
  args: {
    approval: {
      ...proposal,
      state: 'approved',
      detail: { ...proposal.detail, choice: 'Add checks' },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /^Details of / }));
    await expect(canvas.getByText('npm test')).toBeVisible();
    await expect(canvas.getByText('Selected: Add checks')).toBeVisible();
  },
};

/**
 * Last, since its dialog stays open.
 *
 * @type {StoryObj<typeof ChooseDecision>}
 */
export const Confirming = {
  play: async ({ canvas }) => {
    await pick(canvas, 'Add checks');
    const dialog = await canvas.findByRole('dialog');
    await expect(within(dialog).getByText('npm test')).toBeVisible();
  },
};
