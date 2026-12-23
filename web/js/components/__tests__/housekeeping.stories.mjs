import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { CleanupActions } from '../../pages/nodes/housekeeping.mjs';
import { expectTableFits } from './table-fits.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const path = 'worktrees/acme-web/j_01ma2q7c8kx4t9v3m5n6p7r8s9';

/** @type {Meta<typeof CleanupActions>} */
export default {
  title: 'Pages/Housekeeping',
  component: CleanupActions,
  args: {
    actions: [
      {
        what: 'worktree',
        path,
        bytes: 734_003_200,
        note: 'idle for 3 days',
        done: true,
      },
      { what: 'scratch', path: 'scratch/j_01ma2q7c8k', bytes: 4096 },
      { what: 'memory', path: 'm_01ma2q7c8kx', bytes: 512, note: 'unused' },
    ],
  },
};

/**
 * In a dialog on a phone a path has a line of its own.
 *
 * @type {StoryObj<typeof CleanupActions>}
 */
export const Actions = {
  play: async ({ canvas, canvasElement }) => {
    await expectTableFits(canvasElement);
    const row = canvas.getAllByRole('row')[1];
    const code = within(row).getByText(path);
    const lines = new Set(
      [...code.getClientRects()].map(({ top }) => Math.round(top))
    );
    await expect(lines.size).toBeLessThanOrEqual(2);
    await expect(row.getBoundingClientRect().height).toBeLessThan(140);
  },
};

/** @type {StoryObj<typeof CleanupActions>} */
export const Nothing = {
  args: { actions: [] },
  render: args => html`<${CleanupActions} ...${args} />`,
};
