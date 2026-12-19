import { expect, fn, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { ACCOUNT_COLUMNS } from '../../pages/accounts.mjs';
import { AccountRow } from '../../pages/accounts/account-row.mjs';
import { DataTable } from '../ui.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const account = {
  id: 'a1',
  label: 'Work',
  provider: 'codex',
  enabled: true,
  weight: 1,
  autoHeadroom: 97,
  authKind: 'cli_login',
  lastVerifiedAt: Date.now() - HOUR,
  lastUsedAt: null,
};
const weekly = {
  kind: 'weekly',
  usedPercent: 3,
  observedAt: Date.now() - 360_000,
  resetsAt: Date.now() + 120 * HOUR,
  windowMinutes: 10_080,
};

/** @type {Meta<typeof AccountRow>} */
export default {
  title: 'Data/AccountRow',
  component: AccountRow,
  args: { account, reload: fn(), onReplace: fn(), onLogin: fn() },
  render: args =>
    html`<${DataTable} caption="Accounts" columns=${ACCOUNT_COLUMNS}>
      <${AccountRow} ...${args} />
    <//>`,
};

/** @type {StoryObj<typeof AccountRow>} */
export const SignedIn = {
  args: { windows: [weekly] },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const again = canvas.getByRole('button', { name: 'Sign in again as Work' });
    await expect(again).toHaveTextContent('');
    await expect(canvas.queryByText('Sign in')).toBeNull();
    await expect(canvas.getByText('3.0%')).toBeVisible();
    await expect(canvas.getByText('resets in 5 d')).toBeVisible();
    const meter = canvas.getByRole('progressbar', { name: '7d' });
    meter.focus();
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/As of .+ · Reset .+/);
    await userEvent.click(again);
    await expect(args.onLogin).toHaveBeenCalledWith(account);
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const TwoWindows = {
  args: {
    windows: [
      weekly,
      {
        ...weekly,
        kind: 'session',
        windowMinutes: 300,
        usedPercent: 94,
        resetsAt: Date.now() + HOUR,
      },
    ],
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const NeedsSignIn = {
  args: { account: { ...account, lastVerifiedAt: null } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Sign in')).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Sign in again as Work' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const AuthError = {
  args: {
    account: {
      ...account,
      lastErrorClass: 'auth',
      lastError: 'Sign-in expired',
    },
  },
  play: NeedsSignIn.play,
};

/** @type {StoryObj<typeof AccountRow>} */
export const Failing = {
  args: {
    account: {
      ...account,
      authKind: 'api_key',
      lastErrorClass: 'auth',
      lastError: 'Invalid key',
    },
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const Disabled = {
  args: { account: { ...account, enabled: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: 'Enable Work' })
    ).toBeVisible();
    await expect(canvas.queryByText('Sign in')).toBeNull();
  },
};
