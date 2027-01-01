import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { BulkResults } from '../bulk-results.mjs';
import { main } from './card-spacing.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof BulkResults>} */
export default {
  title: 'Components/BulkResults',
  component: BulkResults,
  args: { label: 'Decision results', verb: 'decided', dismiss: () => {} },
  render: args => main(() => html`<${BulkResults} ...${args} />`),
};

const completed = Array.from({ length: 19 }, (_, i) => ({
  ref: i === 0 ? '4SQX' : `Q${100 + i}`,
}));
const skipped = [
  { ref: 'R73B', reason: 'This request was already decided.' },
  {
    ref: 'P91F',
    reason:
      'The tested candidate changed while you were confirming. Review the new changes before approving this request.',
  },
];

/** @type {StoryObj<typeof BulkResults>} */
export const AllSucceeded = {
  args: { results: completed },
  play: async ({ canvas }) => {
    const report = within(
      canvas.getByRole('region', { name: 'Decision results' })
    );
    const summary = report.getByText('19 decided');
    await expect(canvas.getByRole('status')).toHaveTextContent('19 decided');
    await expect(report.getByText('4SQX')).not.toBeVisible();
    await userEvent.click(summary);
    await expect(report.getByText('4SQX')).toBeVisible();
    await userEvent.click(summary);
    await expect(report.getByText('4SQX')).not.toBeVisible();
    summary.closest('summary')?.blur();
  },
};

/** @type {StoryObj<typeof BulkResults>} */
export const SomeFailed = {
  args: { results: [...completed.slice(0, 17), ...skipped] },
  play: async ({ canvas }) => {
    const report = within(
      canvas.getByRole('region', { name: 'Decision results' })
    );
    const summary = report.getByText('2 skipped · 17 decided');
    await expect(summary).toBeVisible();
    const range = document.createRange();
    range.selectNodeContents(summary);
    await expect(range.getClientRects()).toHaveLength(1);
    await expect(
      report.getByText(/The tested candidate changed/)
    ).toBeVisible();
    await expect(report.getByText('4SQX')).not.toBeVisible();
    await expect(canvas.getByRole('status')).toHaveTextContent(
      skipped[1].reason
    );
    await userEvent.click(summary);
    await expect(report.getByText('4SQX')).toBeVisible();
    await expect(
      report.getByText(/The tested candidate changed/)
    ).toBeVisible();
    await userEvent.click(summary);
    summary.closest('summary')?.blur();
  },
};

/** @type {StoryObj<typeof BulkResults>} */
export const AllFailed = {
  args: { results: skipped },
  play: async ({ canvas, canvasElement }) => {
    const report = within(
      canvas.getByRole('region', { name: 'Decision results' })
    );
    await expect(report.getByText('2 skipped')).toBeVisible();
    await expect(
      report.getByText(/This request was already decided/)
    ).toBeVisible();
    await expect(
      report.getByText(/The tested candidate changed/)
    ).toBeVisible();
    await expect(
      report.getByRole('button', { name: 'Dismiss results' })
    ).toBeVisible();
    await expect(canvasElement.querySelector('summary')).toBeNull();
  },
};
