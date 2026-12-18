import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { JobActions } from '../job-actions.mjs';
import { PriorityBadge, PriorityButton } from '../job-priority.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** A queued job as GET /queue lists it, raised above the rest. */
const JOB = {
  id: 'j_01ma29xsncq7zacrbqwq90',
  title: 'Fix the flaky checkout total test',
  state: 'queued',
  kind: 'task',
  projectId: 'p_01ma1x',
  priority: 2,
  position: 1,
};

/** @type {Meta<typeof PriorityBadge>} */
export default {
  title: 'Data/JobPriority',
  component: PriorityBadge,
  subcomponents: { PriorityButton },
  render: () =>
    html`<p>
        ${JOB.title} <${PriorityBadge} priority=${2} />
        <${PriorityBadge} priority=${-1} />
        <${PriorityBadge} priority=${0} />
      </p>
      <${JobActions} job=${JOB} reload=${() => {}} project="acme-web" />`,
};

/**
 * Priority 0 has no badge; others read high or low, the number in the
 * tooltip. The move buttons say a move can change the priority, and the
 * priority itself changes in a small dialog.
 *
 * @type {StoryObj<typeof PriorityBadge>}
 */
export const QueuedJob = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'high' })
    ).toHaveAccessibleDescription('Priority 2. Higher runs first.');
    await expect(
      canvas.getByRole('button', { name: 'low' })
    ).toHaveAccessibleDescription('Priority -1. Higher runs first.');

    const up = canvas.getByRole('button', { name: `Move up: ${JOB.title}` });
    await expect(up.title).toMatch(/takes its priority/);

    await userEvent.click(
      canvas.getByRole('button', { name: `Priority of ${JOB.title}` })
    );
    const dialog = await within(document.body).findByRole('dialog', {
      name: 'Job priority',
    });
    await expect(within(dialog).getByLabelText(/Priority/)).toHaveValue(2);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};
