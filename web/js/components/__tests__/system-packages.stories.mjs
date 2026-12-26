import { expect, fn, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { SystemPackages } from '../system-packages.mjs';
import { Card } from '../ui/card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PACKAGES = [
  { name: 'git', installed: '1:2.39.2-1.1', candidate: '1:2.39.5-0+deb12u2' },
  { name: 'tmux', installed: '3.3a-3', candidate: '3.3a-3+deb12u1' },
  {
    name: 'ca-certificates',
    installed: '20230311',
    candidate: '20230311+deb12u1',
  },
];

const AN_HOUR_AGO = Date.now() - 3_600_000;

/** @type {Meta<typeof SystemPackages>} */
export default {
  title: 'Data/SystemPackages',
  component: SystemPackages,
  args: { nodeName: 'build-1', onApply: fn() },
  decorators: [
    (/** @type {any} */ Story) =>
      html`<${Card} title="build-1"><${Story} /><//>`,
  ],
};

/** @type {StoryObj<typeof SystemPackages>} */
export const Available = {
  args: {
    system: { helper: 'installed', packages: PACKAGES, lastRun: null },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('rowheader', { name: 'tmux' })).toBeVisible();
    // A table that scrolls sideways is out of a keyboard's reach: on a phone
    // the versions wrap instead.
    const wrap = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.table-wrap')
    );
    await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
    canvas.getByRole('button', { name: 'Apply' }).click();
    await expect(args.onApply).toHaveBeenCalled();
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const AwaitingApproval = {
  args: {
    system: { helper: 'installed', packages: PACKAGES, lastRun: null },
    pending: 'An update is already pending on this node',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: 'Apply' })).toBeDisabled();
    await expect(
      canvas.getByText('An update is already pending on this node.')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const HelperMissing = {
  args: {
    system: { helper: 'missing', packages: PACKAGES, lastRun: null },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole('button', { name: 'Apply' })).toBeNull();
    await expect(
      canvas.getByText('sudo vespiary install system-updates')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const HelperMismatch = {
  args: {
    system: {
      helper: 'mismatch',
      packages: PACKAGES.slice(0, 1),
      lastRun: null,
      install:
        'sudo vespiary install system-updates --user alex --vespiary-home /home/alex/.vespiary',
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText(
        'sudo vespiary install system-updates --user alex --vespiary-home /home/alex/.vespiary'
      )
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const Unsupported = {
  args: {
    system: { helper: 'unsupported', packages: PACKAGES, lastRun: null },
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const LastRunDone = {
  args: {
    system: {
      helper: 'installed',
      packages: [],
      lastRun: {
        id: 'r1',
        ok: true,
        startedAt: AN_HOUR_AGO - 90_000,
        finishedAt: AN_HOUR_AGO,
        packages: [
          { name: 'git', from: '1:2.39.2-1.1', to: '1:2.39.5-0+deb12u2' },
          { name: 'tmux', from: '3.3a-3', to: '3.3a-3' },
        ],
        skipped: [],
      },
    },
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const LastRunFailed = {
  args: {
    system: {
      helper: 'installed',
      packages: PACKAGES.slice(1),
      lastRun: {
        id: 'r2',
        ok: false,
        startedAt: AN_HOUR_AGO - 400_000,
        finishedAt: AN_HOUR_AGO,
        packages: [{ name: 'tmux', from: '3.3a-3', to: '3.3a-3' }],
        skipped: [],
        error:
          'apt-get update exited 100: E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242 (unattended-upgr)',
      },
    },
  },
};

/** @type {StoryObj<typeof SystemPackages>} */
export const NothingToShow = {
  args: { system: { helper: 'installed', packages: [], lastRun: null } },
};
