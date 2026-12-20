import { useState } from 'preact/hooks';
import { expect, within, userEvent } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ReviewSettings } from '../../pages/projects/review-settings.mjs';
import { AutopilotBadge, ReviewHistory } from '../autopilot.mjs';

export default {
  title: 'Jobs/ReviewAutopilot',
  component: AutopilotBadge,
  subcomponents: { ReviewHistory },
};

const head = 'b'.repeat(40);
const round = {
  head,
  reviewId: 'j_review',
  verdict: 'CHANGES REQUESTED',
  blockers: ['src/store.mjs:90 loses a saved edit'],
  minors: ['src/store.mjs:98 clarify the label'],
};
/** @import {StoryObj} from '@storybook/preact-vite' */
/** @type {StoryObj} */
export const Waiting = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText(
        'Review loop: round 9/12, extended automatically, needs owner'
      )
    ).toBeVisible();
    await userEvent.click(canvas.getByText('MINOR follow-up'));
    await expect(canvas.getByText('Copy for issue')).toBeVisible();
  },
  render: () =>
    html`<${ReviewHistory}
      job=${{ id: 'j_work', autopilot: { root: 'j_work', round: 9, limit: 12, automatic: true, status: 'needs owner', history: [round] } }}
      reload=${() => {}}
    />`,
};
export const Automatic = {
  render: () =>
    html`<div class="stack">
      ${[null, 'approved', 'review failed', 'stopped', 'fixing'].map(status => html`<div><${AutopilotBadge} job=${{ autopilot: { status } }} /></div>`)}
    </div>`,
};

/** A project inheriting the instance defaults. */
const Editor = () => {
  const [values, set] = useState({});
  return html`<${ReviewSettings} values=${values} onChange=${set} />`;
};

/** @type {StoryObj} */
export const Paused = {
  render: () => html`<${Editor} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText('Review'));
    const control = canvas.getByLabelText('Review autopilot');
    await userEvent.selectOptions(control, 'false');
    await expect(control).toHaveValue('false');
    await expect(
      canvas.getByLabelText('Automatically fix release blockers')
    ).toBeChecked();
  },
};

/** @type {StoryObj} */
export const Converging = {
  render: () =>
    html`<${ReviewHistory}
      job=${{
        id: 'j_work',
        autopilot: {
          root: 'j_work',
          round: 3,
          limit: 7,
          status: 'approved',
          policy: 'converge',
          trend: 'converging',
          counts: [2, 1, 0],
          history: [
            {
              ...round,
              blockers: [],
              findings: [
                {
                  blocking: true,
                  blocks: false,
                  rule: 'concurrent-actors',
                  location: { file: 'src/store.mjs', line: 12 },
                },
              ],
              followUpIds: ['a'.repeat(64)],
            },
          ],
        },
      }}
      reload=${() => {}}
    />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('img', { name: 'Blockers per round: 2, 1, 0' })
    ).toBeVisible();
    await expect(canvas.getByText(/Downgraded by policy/)).toBeVisible();
  },
};
