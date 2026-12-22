import { expect, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ApprovalCard } from '../approval-card.mjs';
import { DecisionCard } from '../decision-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const REPORT = 'The retry keeps the old rank.';

/** What the list and the approval itself share. */
const BASE = {
  id: 'ap_1',
  ref: 'KQ7M2P',
  summary: 'Review of the queue change',
  state: 'pending',
  requestedBy: 'vespiary',
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
};

/** @type {Meta<typeof ApprovalCard>} */
export default {
  title: 'Components/ApprovalDetail',
  component: ApprovalCard,
  beforeEach: ({ parameters }) => {
    const real = globalThis.fetch;
    let failures = parameters.failures ?? 0;
    globalThis.fetch = async input => {
      if (!String(input).endsWith('/approvals/KQ7M2P')) {
        return real(input);
      }
      if (failures) {
        failures -= 1;
        return Response.json(
          { error: { code: 'E_INTERNAL', message: 'Unavailable' } },
          { status: 500 }
        );
      }
      return Response.json({
        ...BASE,
        detail: { report: REPORT, context: REPORT, rounds: [], options: [] },
      });
    };
    return () => {
      globalThis.fetch = real;
    };
  },
};

const REVIEW = {
  ...BASE,
  kind: 'approval',
  detail: { choices: ['another', 'land'] },
  omitted: ['report', 'rounds'],
};

/** A listed row fetches its report once it opens.
 * @type {StoryObj<typeof ApprovalCard>} */
export const LoadsOnOpen = {
  render: () => html`<${ApprovalCard} approval=${REVIEW} />`,
  play: async ({ canvas }) => {
    await expect(canvas.queryByText(REPORT)).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: /Details/ }));
    const report = await canvas.findByText(REPORT);
    await expect(report).toBeVisible();
  },
};

/** A failure can be tried again in place.
 * @type {StoryObj<typeof ApprovalCard>} */
export const Retries = {
  ...LoadsOnOpen,
  parameters: { failures: 1 },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /Details/ }));
    const problem = await canvas.findByText(/Unavailable/);
    await expect(problem).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: /retry|again/i }));
    const report = await canvas.findByText(REPORT);
    await expect(report).toBeVisible();
  },
};

/** A decision keeps its choices on the row and fetches its context.
 * @type {StoryObj<typeof ApprovalCard>} */
export const Decision = {
  render: () =>
    html`<${DecisionCard}
      approval=${{
        ...BASE,
        kind: 'orchestrator.decision',
        detail: { options: [{ label: 'Proceed', consequence: 'Goes on.' }] },
        omitted: ['context'],
      }}
    />`,
  play: LoadsOnOpen.play,
};
