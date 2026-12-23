import { expect, fn, within } from 'storybook/test';

import { GitGrantsPanel } from '../git-grants-panel.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof GitGrantsPanel>} */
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
  connection: { inspection, needs: {} },
};

export const Granted = { args: { account, now } };
export const Missing = {
  args: {
    account: { ...account, connection: { inspection, needs: { ci: 'read' } } },
    now,
  },
};
export const Expired = {
  args: { account: { ...account, expiresAt: now - 60 }, now },
};
/** @type {import('@storybook/preact-vite').StoryObj<typeof GitGrantsPanel>} */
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
