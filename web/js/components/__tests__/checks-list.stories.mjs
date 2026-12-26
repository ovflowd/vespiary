import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ChecksList } from '../checks-list.mjs';
import { Card } from '../ui/card.mjs';
import { Empty } from '../ui/empty.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */
/** @import { CheckItem } from '../../types.d.ts' */

/** @type {CheckItem[]} */
const EVERY_STATUS = [
  {
    key: 'manifest',
    status: 'ok',
    name: 'runner install',
    message: 'installed',
  },
  {
    key: 'identity',
    status: 'warn',
    name: 'git identity',
    message:
      'no default profile and no executor.gitUser.email: commits as vespiary@localhost, which no host verifies',
    action: { command: 'vespiary git profiles add --default' },
  },
  {
    key: 'polkit',
    status: 'fail',
    name: 'polkit rule',
    message: 'run as root',
    action: { command: 'sudo vespiary install runners' },
  },
  {
    key: 'codex',
    status: 'skip',
    name: 'codex runners',
    message: 'turn on runners.codex.enabled',
  },
  {
    key: 'lookup',
    status: 'info',
    name: 'profile work',
    message:
      'optional: github.com shows nothing of user octo without signing in, and the check sends no token',
    action: { href: '#/integrations/git?tab=profiles', label: 'Open profiles' },
  },
];

/** @type {Meta<typeof ChecksList>} */
export default {
  title: 'Data/ChecksList',
  component: ChecksList,
  args: { label: 'Checks on this node' },
  decorators: [
    (/** @type {any} */ Story) =>
      html`<${Card} title="Checks on this node"><${Story} /><//>`,
  ],
};

/** @type {StoryObj<typeof ChecksList>} */
export const EveryStatus = {
  args: { checks: EVERY_STATUS },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText('1 failure, 1 warning, 1 note, 1 skipped, 1 passed')
    ).toBeVisible();
    const rows = canvas.getAllByRole('listitem');
    await expect(rows.map(row => row.className)).toEqual([
      'check-row tone-danger',
      'check-row tone-warn',
      'check-row tone-info',
      'check-row tone-neutral',
      'check-row tone-ok',
    ]);
    await expect(canvas.getByRole('img', { name: 'Failed' })).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChecksList>} */
export const AllPassed = {
  args: {
    checks: [
      { key: 'a', status: 'ok', name: 'runner install', message: 'installed' },
      { key: 'b', status: 'ok', name: 'systemd', message: 'version 257' },
      { key: 'c', status: 'ok', name: 'polkit', message: 'version 126' },
    ],
  },
};

/** @type {StoryObj<typeof ChecksList>} */
export const LongText = {
  args: {
    checks: [
      {
        key: 'key',
        status: 'warn',
        name: 'profile release-signing-with-a-rather-long-name',
        message:
          'key not on that account: github.com user octo-release-engineering lists no such signing key. Add the public key there at https://github.com/settings/ssh/new?type=signing_key_for_the_release_profile_used_by_every_project, then run the check again: commits only show as verified once the host lists the key and the email is verified there.',
        action: {
          command:
            'vespiary git profiles check release-signing-with-a-rather-long-name --account octo-release-engineering',
        },
      },
      {
        key: 'token',
        status: 'ok',
        name: 'account octo',
        message: 'can push',
      },
    ],
  },
};

/** @type {StoryObj<typeof ChecksList>} */
export const Actions = {
  args: {
    checks: EVERY_STATUS.filter(check => check.action),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Copy fix for polkit rule' })
    ).toHaveTextContent('Copy');
    await expect(
      canvas.getByRole('button', { name: 'Copy fix for git identity' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Open profiles' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof ChecksList>} */
export const EmptyList = {
  args: { checks: [] },
};

/** @type {StoryObj<typeof ChecksList>} */
export const CustomEmpty = {
  args: {
    checks: [],
    empty: html`<${Empty} title="No runner pools on this node">
      <p>Add a pool to see its checks here.</p>
    <//>`,
  },
};

/** @type {StoryObj<typeof ChecksList>} */
export const Loading = {
  args: { checks: [], loading: true },
};

/** @type {StoryObj<typeof ChecksList>} */
export const Reloading = {
  args: { checks: EVERY_STATUS.slice(0, 2), loading: true },
};
