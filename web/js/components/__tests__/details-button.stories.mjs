import { expect, userEvent, within } from 'storybook/test';

import { FollowupsList } from '../../pages/followups.mjs';
import { DetailsButton } from '../details-button.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const short = 'Keep the original title.';
const long =
  'Keep the original title when the work item is displayed in the review report. '.repeat(
    12
  );
const item = {
  id: 'finding-1',
  project: 'Dashboard',
  projectId: 'dashboard',
  workId: 'work-1',
  workTitle: 'A long original work item title for the follow-up',
  reviewId: 'review-1',
  canExport: true,
  createdAt: Date.now() - 60_000,
  finding: {
    severity: 'medium',
    class: 'maintainability',
    location: {
      file: 'web/js/components/a-very-long-component-name.mjs',
      line: 12,
    },
    suggestion: short,
    reproduction: 'Open the review report.',
  },
};

/** @type {Meta<typeof FollowupsList>} */
export default {
  title: 'Data/FollowupDetails',
  component: FollowupsList,
  subcomponents: { DetailsButton },
  args: { items: [item], admin: true, refresh: () => {} },
};

/** @type {StoryObj<typeof FollowupsList>} */
export const Closed = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = canvas.getByRole('button', { name: /^Details of/ });
    const panel = document.getElementById(
      button.getAttribute('aria-controls') ?? ''
    );
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(panel).not.toBeVisible();
    const table = canvasElement.querySelector('.finding-table');
    if (!table) {
      throw new Error('Missing follow-up table');
    }
    await expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
    await expect(canvas.getByText(short)).not.toHaveAttribute(
      'aria-describedby'
    );
    canvas.getByRole('button', { name: /^More actions/ }).focus();
    await userEvent.tab();
    await expect(button).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(panel).toBeVisible();
    await expect(canvas.getByText('Open the review report.')).toBeVisible();
    await userEvent.keyboard(' ');
    await expect(panel).not.toBeVisible();
  },
};

/** @type {StoryObj<typeof FollowupsList>} */
export const Open = {
  args: { detail: item },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: /^Details of/ })
    ).toHaveAttribute('aria-expanded', 'true');
    await expect(canvas.getByText('Open the review report.')).toBeVisible();
  },
};

/** @type {StoryObj<typeof FollowupsList>} */
export const LongFinding = {
  args: {
    items: [{ ...item, finding: { ...item.finding, suggestion: long } }],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const summary = canvas.getByText(long.trim());
    await expect(summary.scrollHeight).toBeGreaterThan(summary.clientHeight);
    await userEvent.hover(summary);
    const tooltip = await canvas.findByRole('tooltip');
    await expect(tooltip).toHaveTextContent(long.trim());
    await userEvent.click(canvas.getByRole('button', { name: /^Details of/ }));
    await expect(canvas.getByText('Open the review report.')).toBeVisible();
  },
};
