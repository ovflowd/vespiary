import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { BulkResults } from '../bulk-results.mjs';
import { main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof BulkResults>} */
export default {
  title: 'Components/BulkResults',
  component: BulkResults,
  args: { noun: 'approval', verb: 'decided', dismiss: () => {} },
  render: args => main(() => html`<${BulkResults} ...${args} />`),
};

const completed = [
  { ref: '4SQX', icon: 'approvals', title: 'Deploy the new dashboard' },
  { ref: 'H2KW', icon: 'file', title: 'Write back the release notes' },
  { ref: 'JB96', icon: 'eye', title: 'Extend the navigation review' },
];
const many = [
  ...completed,
  ...Array.from({ length: 14 }, (_, i) => ({
    ref: `Q${100 + i}`,
    icon: 'question',
    title: `Review release candidate ${i + 1}`,
  })),
];
const skipped = [
  {
    ref: 'R73B',
    icon: 'updates',
    title: 'Upgrade system packages',
    reason: 'This request was already decided.',
  },
  {
    ref: 'P91F',
    icon: 'git-merge',
    title: 'Land the account settings changes',
    reason:
      'The tested candidate changed while you were confirming. Review the new changes before approving this request.',
  },
];

/** @type {StoryObj<typeof BulkResults>} */
export const AllSucceeded = {
  args: { results: completed },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('heading', { name: '3 approvals decided' })
    ).toBeVisible();
    await expect(canvas.getByRole('status')).toHaveTextContent(
      '3 approvals decided'
    );
    await expect(canvas.getAllByText('Decided')).toHaveLength(3);
    await expect(
      canvas.getByRole('link', { name: 'Approval request 4SQX' })
    ).toHaveAttribute('href', '#/approvals?ref=4SQX');
  },
};

/** @type {StoryObj<typeof BulkResults>} */
export const SomeFailed = {
  args: { results: [...many, ...skipped] },
  play: async ({ canvas }) => {
    const report = within(
      canvas.getByRole('region', { name: '17 approvals decided, 2 skipped' })
    );
    const summary = report.getByText('Successful items');
    await expect(
      report.getAllByRole('listitem').filter(item => item.checkVisibility())
    ).toHaveLength(2);
    await expect(report.getByText(skipped[1].reason)).toBeVisible();
    await expect(report.getByText('4SQX')).not.toBeVisible();
    await expect(canvas.getByRole('status')).toHaveTextContent(
      skipped[1].reason
    );
    await userEvent.click(summary);
    await expect(report.getByText('4SQX')).toBeVisible();
    await expect(report.getAllByRole('listitem')[0]).toHaveTextContent('R73B');
    await userEvent.click(summary);
    summary.closest('summary')?.blur();
  },
};

/** @type {StoryObj<typeof BulkResults>} */
export const AllFailed = {
  args: { results: skipped },
  play: async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByRole('heading', { name: '2 approvals skipped' })
    ).toBeVisible();
    await expect(canvas.getAllByText('Skipped')).toHaveLength(2);
    await expect(canvas.getByText(skipped[0].reason)).toBeVisible();
    await expect(canvas.getByText(skipped[1].reason)).toBeVisible();
    await expect(canvasElement.querySelector('summary')).toBeNull();
  },
};

/** @type {StoryObj<typeof BulkResults>} */
export const LongTitles = {
  args: {
    noun: 'landing',
    verb: 'approved',
    results: [...completed.slice(0, 1), skipped[1]].map((item, i) => ({
      ...item,
      icon: 'git-merge',
      job: `j_example_${i}`,
      title: `${item.title} across every supported deployment target with the updated permissions for the staging and production environments and a new migration guide`,
    })),
  },
  play: async ({ canvas }) => {
    const report = canvas.getByRole('region', {
      name: '1 landing approved, 1 skipped',
    });
    const title = within(report).getByRole('link', {
      name: /^Land the account/,
    });
    await expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
    await expect(report.scrollWidth).toBeLessThanOrEqual(report.clientWidth);
    await expect(within(report).getByText('Approved')).toBeVisible();
  },
};

/** @type {StoryObj<typeof BulkResults>} */
export const ManySucceeded = {
  args: { results: many },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('heading', { name: '17 approvals decided' })
    ).toBeVisible();
    await expect(canvas.getByText('4SQX')).not.toBeVisible();
    const summary = canvas.getByText('Successful items');
    await userEvent.click(summary);
    await expect(canvas.getByText('4SQX')).toBeVisible();
    await userEvent.click(summary);
    await expect(canvas.getByText('4SQX')).not.toBeVisible();
    summary.closest('summary')?.blur();
  },
};
