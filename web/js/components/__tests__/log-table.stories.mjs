import { expect, userEvent } from 'storybook/test';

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
    type: 'alert',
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
    type: 'job.failed',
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
    type: 'settings.set',
    description: 'the CLI changed janitor settings',
    level: 'notice',
    node: '',
    at: Date.now() - 30 * MINUTE,
  },
  {
    id: 'e2',
    category: 'Jobs',
    event: 'Job queued',
    type: 'job.queued',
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
export const Default = { args: { rows: ROWS } };

/** @type {StoryObj<typeof LogTable>} */
export const Errors = {
  args: { rows: ROWS.filter(row => row.level === 'error'), caption: 'Errors' },
};

const jobs = ROWS.filter(row => row.category === 'Jobs').map(row => ({
  ...row,
  tooltip: `${row.description}\nJob: ${row.id}\nNode: n_${row.node}`,
}));

/** @type {StoryObj<typeof LogTable>} */
export const DiagnosticDetails = {
  args: { rows: jobs },
  play: async ({ canvas }) => {
    for (const row of jobs) {
      const message = canvas.getByText(row.description, {
        selector: '.log-text',
      });
      await userEvent.hover(message);
      await expect(canvas.getByRole('tooltip').textContent).toBe(row.tooltip);
      await userEvent.unhover(message);
    }
  },
};
