import { expect, userEvent, within } from 'storybook/test';

import { LogTable } from '../log-table.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { LogRow } from '../log-table.mjs' */

const MINUTE = 60_000;

/** @type {LogRow[]} */
const ROWS = [
  {
    id: 'e5',
    category: 'Alerts',
    event: 'Node down',
    description: 'Node build-2 stopped answering 3 minutes ago',
    level: 'error',
    node: 'primary',
    at: Date.now() - 2 * MINUTE,
    href: '#/nodes',
    fresh: true,
  },
  {
    id: 'e4',
    category: 'Jobs',
    event: 'Job failed',
    description:
      'Move CI to Node 26: tests failed in packages/web after the lockfile changed, see the job log for the failing suites and their output',
    level: 'warning',
    node: 'build-1',
    at: Date.now() - 9 * MINUTE,
    href: '#/jobs/j_1',
  },
  {
    id: 'a3',
    category: 'Admin',
    event: 'Settings set',
    description: 'the CLI changed janitor settings',
    level: 'notice',
    node: '',
    at: Date.now() - 30 * MINUTE,
  },
  {
    id: 'e2',
    category: 'Jobs',
    event: 'Job queued',
    description: 'Fix the login redirect',
    level: 'info',
    node: 'primary',
    at: Date.now() - 60 * MINUTE,
    href: '#/jobs/j_2',
  },
];

/** @type {Meta<typeof LogTable>} */
export default {
  title: 'Data/LogTable',
  component: LogTable,
};

/** @type {StoryObj<typeof LogTable>} */
export const Default = {
  args: { rows: ROWS },
  play: async ({ canvas, canvasElement }) => {
    const wrap = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.table-wrap')
    );
    await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
    await expect(canvas.getByText('warning')).toBeVisible();
    for (const time of canvasElement.querySelectorAll('time')) {
      await expect(time.getClientRects()).toHaveLength(1);
    }
  },
};

/** @type {StoryObj<typeof LogTable>} */
export const Errors = {
  args: { rows: ROWS.filter(row => row.level === 'error'), caption: 'Errors' },
};

/** @type {LogRow[]} */
const LINKED = [
  {
    ...ROWS[1],
    parts: [
      { text: 'Move CI to Node 26', href: '#/jobs/j_1' },
      ': tests failed in packages/web after the lockfile changed, see the job log for the failing suites and their output, then compare them with ',
      { text: 'the last green run', href: '#/jobs/j_0' },
    ],
    record: {
      type: 'job.failed',
      subject: { kind: 'job', id: 'j_1' },
      data: { exitCode: 1, note: '[redacted]' },
    },
  },
];

/**
 * One link per target, and the whole text while the keyboard is on one, even
 * past the two lines a description has.
 *
 * @type {StoryObj<typeof LogTable>}
 */
export const KeyboardFocus = {
  args: { rows: LINKED },
  play: async ({ canvas }) => {
    const [first, last, ...others] = canvas.getAllByRole('link');
    await expect(others).toHaveLength(0);
    await expect(first).toHaveTextContent('Move CI to Node 26');
    const box = /** @type {HTMLElement} */ (last.parentElement);
    first.focus();
    await userEvent.tab();
    await expect(last).toHaveFocus();
    await expect(getComputedStyle(box).overflow).toBe('visible');
    await expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      box.getBoundingClientRect().bottom + 1
    );
  },
};

/**
 * Codes and ids are in the details, which a button opens. A click in them or
 * beside them does not open the row's page.
 *
 * @type {StoryObj<typeof LogTable>}
 */
export const DiagnosticDetails = {
  args: { rows: LINKED },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvasElement).not.toHaveTextContent('job.failed');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Details of Job failed' })
    );
    const dialog = await canvas.findByRole('dialog', { name: 'Job failed' });
    await expect(dialog).toHaveTextContent('job.failed');
    await expect(dialog).toHaveTextContent('j_1');
    await expect(dialog).not.toHaveTextContent('redacted');

    const { hash } = window.location;
    await userEvent.click(within(dialog).getByRole('heading'));
    await userEvent.dblClick(within(dialog).getByText('job.failed'));
    await userEvent.click(dialog);
    await expect(window.location.hash).toBe(hash);
  },
};
