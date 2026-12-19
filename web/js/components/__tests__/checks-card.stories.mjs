import { expect, userEvent, within } from 'storybook/test';

import { ChecksCard } from '../checks-card.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { CheckItem } from '../../types.d.ts' */

/** Simulates a successful retry. */
const reload = async () => {};

/** @type {CheckItem[]} */
const checks = [
  {
    key: 'profile',
    name: 'git profile claudio',
    status: 'ok',
    message: 'Signing key registered',
    href: '#/integrations/git?tab=profiles',
    recheck: reload,
  },
  {
    key: 'account',
    name: 'git account Personal',
    status: 'ok',
    message: 'as ovflowd, 1/1 repositories reachable',
    href: '#/integrations/git',
    recheck: reload,
  },
];

/** @type {Meta<typeof ChecksCard>} */
export default {
  title: 'Data/ChecksCard',
  component: ChecksCard,
  args: {
    label: 'Git checks',
    checks,
    checkedAt: Date.now() - 180000,
    commands: ['vespiary git doctor'],
    reload,
  },
};

/** @type {StoryObj<typeof ChecksCard>} */
export const Passed = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'All 2 checks passed' })
    ).toHaveAttribute('aria-expanded', 'false');
    await expect(canvas.queryByRole('list')).toBeNull();
  },
};

/** @type {StoryObj<typeof ChecksCard>} */
export const Expanded = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'All 2 checks passed' })
    );
    await expect(canvas.getAllByRole('listitem')).toHaveLength(2);
    await expect(
      canvas.getByRole('link', { name: 'git account Personal' })
    ).toHaveAttribute('href', '#/integrations/git');
    await expect(
      canvas.getByRole('button', { name: 'Re-check git account Personal' })
    ).toHaveClass('ghost');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Re-check git account Personal' })
    );
  },
};

/** @type {StoryObj<typeof ChecksCard>} */
export const Failures = {
  args: {
    checks: [
      ...checks,
      {
        key: 'work',
        name: 'git account Work',
        status: 'fail',
        message: 'The token has expired',
        hint: 'Renew the token on the host.',
        href: '#/integrations/git',
        recheck: reload,
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: '1 of 3 checks need attention' })
    ).toHaveAttribute('aria-expanded', 'true');
    await expect(canvas.getAllByRole('listitem')).toHaveLength(1);
    await expect(
      canvas.getByText('Renew the token on the host.')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChecksCard>} */
export const Checking = {
  args: { loading: true, checks: [], checkedAt: undefined },
};
