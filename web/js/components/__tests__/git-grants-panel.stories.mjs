import { expect, fn, within } from 'storybook/test';

import { GitGrantsPanel } from '../git-grants-panel.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof GitGrantsPanel>} */
export default {
  title: 'Integration/GitGrantsPanel',
  component: GitGrantsPanel,
  args: { onVerify: fn(), onEdit: fn() },
};

const now = Date.UTC(2026, 11, 19);
const grants = [
  {
    capability: 'code',
    access: 'write',
    status: 'granted',
    source: 'reported',
  },
  { capability: 'ci', access: 'read', status: 'granted', source: 'reported' },
];
const inspection = {
  login: 'release-bot',
  organizations: 2,
  repositories: 6,
  scopes: ['repo'],
  verifiedAt: now,
  grants,
};
const account = {
  expiresAt: now + 86400000,
  connection: { inspection, needs: {}, selection: { ci: 'read' } },
};

export const Granted = { args: { account, now } };
/** @type {StoryObj<typeof GitGrantsPanel>} */
export const AppCiWrite = {
  args: { account, now, onToggleCiWrite: fn() },
  play: async ({ canvas, args, userEvent }) => {
    const button = canvas.getByRole('button', { name: 'Allow CI write' });
    await expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    await userEvent.click(button);
    await expect(args.onToggleCiWrite).toHaveBeenCalledOnce();
  },
};
/** @type {StoryObj<typeof GitGrantsPanel>} */
export const AppCiWriteEnabled = {
  args: {
    account: {
      ...account,
      connection: { ...account.connection, selection: { ci: 'write' } },
    },
    now,
    onToggleCiWrite: fn(),
  },
  play: async ({ canvas, args, userEvent }) => {
    const button = canvas.getByRole('button', { name: 'Disable CI write' });
    await expect(button).not.toHaveAttribute('aria-haspopup');
    await userEvent.click(button);
    await expect(args.onToggleCiWrite).toHaveBeenCalledOnce();
  },
};
export const Missing = {
  args: {
    account: { ...account, connection: { inspection, needs: { ci: 'read' } } },
    now,
  },
};
export const Expired = {
  args: { account: { ...account, expiresAt: now - 60 }, now },
};
/** @type {StoryObj<typeof GitGrantsPanel>} */
export const RenewsItself = {
  args: { account: { ...account, expiresAt: null }, now },
  play: async ({ canvasElement }) => {
    const line = within(canvasElement).getByText(/^Last verified/);
    await expect(line).not.toHaveTextContent(/·|expir/i);
  },
};
export const ProbeOnly = {
  args: {
    account: {
      ...account,
      connection: {
        needs: {},
        inspection: {
          ...inspection,
          scopes: null,
          grants: [
            {
              capability: 'code',
              access: 'write',
              status: 'unverified',
              source: 'probe',
            },
            {
              capability: 'ci',
              access: 'read',
              status: 'granted',
              source: 'probe',
            },
          ],
        },
      },
    },
    now,
  },
};
