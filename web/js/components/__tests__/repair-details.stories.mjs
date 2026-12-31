import { expect, userEvent, within } from 'storybook/test';

import { RepairDetails } from '../../pages/queue/repair-details.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof RepairDetails>} */
export default {
  title: 'Pages/ConflictRepair',
  component: RepairDetails,
};

const main = '## Changes\n- Group runs by project.\n';
const incoming = '## Changes\n- Link to the latest build.\n';
const hunk = {
  path: 'CHANGELOG.md',
  main,
  incoming,
  resolution: `${main}- Link to the latest build.\n`,
};
const diff =
  'diff --git a/CHANGELOG.md b/CHANGELOG.md\nindex abc..def 100644\n--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ -1 +1 @@\n-Old\n+<script>example</script>\n';

/** @type {StoryObj<typeof RepairDetails>} */
export const InReview = {
  args: {
    repair: {
      stage: 'reviewing',
      attempts: [],
      report: { hunks: [hunk], diff },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /Conflict in/ }));
    const dialog = canvas.getByRole('dialog');
    await expect(canvas.getByRole('status')).toHaveTextContent('In review');
    await expect(canvas.getByText('Target')).toBeVisible();
    await expect(canvas.getByText('Work')).toBeVisible();
    await expect(dialog.querySelector('tr.add')).toHaveTextContent(
      '<script>example</script>'
    );
    await expect(dialog.querySelector('tr.delete')).toHaveTextContent('Old');
    await expect(dialog).not.toHaveTextContent('diff --git');
    const [target, work, result] = dialog.querySelectorAll('.conflict-side');
    if (window.innerWidth > 900) {
      await expect(target.getBoundingClientRect().top).toBe(
        result.getBoundingClientRect().top
      );
    } else {
      await expect(work.getBoundingClientRect().top).toBeGreaterThan(
        target.getBoundingClientRect().top
      );
    }
  },
};

const long = 'x'.repeat(4000);
/** @type {StoryObj<typeof RepairDetails>} */
export const Approved = {
  args: {
    repair: {
      stage: 'checking',
      approved: 'abcdef1',
      attempts: [
        {
          target: 'codex:mini',
          status: 'proposed',
          tokens: 610,
          duration: 9000,
        },
      ],
      report: {
        hunks: [
          hunk,
          { path: hunk.path, main: '', incoming: long, resolution: long },
          {
            path: 'src/example.mjs',
            main: 'old\n'.repeat(500),
            incoming: '',
            resolution: '',
          },
        ],
        diff: `${diff}+${
          long
        }\ndiff --git a/photo.png b/photo.png\nBinary files a/photo.png and b/photo.png differ\n`,
      },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: /Conflict in 2 files/ })
    );
    const dialog = canvas.getByRole('dialog');
    await expect(canvas.getByRole('status')).toHaveTextContent('Approved');
    await expect(canvas.getByRole('status')).toHaveTextContent(
      'Proposed by codex:mini'
    );
    await expect(canvas.getByText('Conflict 2 of 2')).toBeVisible();
    await expect(canvas.getByText(/Binary file:/)).toBeVisible();
    await userEvent.click(canvas.getByText(/src\/example.mjs/));
    await expect(canvas.getByText('All lines removed')).toBeVisible();
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  },
};

/** @param {string[]} files - Recorded paths
 * @param {any[]} hunks - Text conflicts, when recorded
 * @param {string} title - Expected count in the control and dialog
 * @returns {StoryObj<typeof RepairDetails>} Recorded file coverage */
const recordedPaths = (files, hunks, title) => ({
  args: { repair: { stage: 'parked', attempts: [], report: { files, hunks } } },
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: `${title} · stopped, needs a person` })
    );
    const dialog = canvas.getByRole('dialog', { name: title });
    await expect(
      within(dialog).getAllByText('package-lock.json', { selector: 'code' })
    ).toHaveLength(1);
    if (hunks.length) {
      await expect(
        within(dialog).getByText('CHANGELOG.md · 2 conflicts')
      ).toBeVisible();
    }
  },
});

export const GeneratedFileOnly = recordedPaths(
  ['package-lock.json'],
  [],
  'Conflict in 1 file'
);
export const MixedAndDuplicatePaths = recordedPaths(
  ['package-lock.json', 'CHANGELOG.md', 'package-lock.json'],
  [hunk, hunk],
  'Conflict in 2 files'
);
/** @type {StoryObj<typeof RepairDetails>} */
export const Reused = {
  args: {
    repair: {
      stage: 'verified',
      attempts: [
        { target: 'codex:mini', status: 'recalled', tokens: 0, duration: 0 },
      ],
      report: { hunks: [hunk], diff },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole('button', { name: /Conflict in/ }));
    const status = canvas.getByRole('status');
    await expect(status).toHaveTextContent('Reused answers of codex:mini');
    await expect(status).not.toHaveTextContent('Resolved by queue rules');
  },
};
