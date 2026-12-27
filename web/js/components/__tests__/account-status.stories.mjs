import { expect, fn, spyOn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { dateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { ACCOUNT_COLUMNS } from '../../pages/accounts.mjs';
import { AccountRow } from '../../pages/accounts/account-row.mjs';
import {
  AccountChoice,
  AccountStatus,
  RepeatAccount,
  SignInButton,
  TestButton,
} from '../account-status.mjs';
import { DataTable } from '../ui/data-table.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const account = {
  id: 'key',
  label: 'Work',
  provider: 'codex',
  authKind: 'api_key',
  enabled: true,
};
const failure = {
  ...account,
  lastErrorClass: 'auth',
  lastError: 'Credential rejected',
  lastErrorAt: Date.now() - 60000,
};

/** @type {Meta<typeof AccountStatus>} */
export default {
  title: 'Forms/AccountStatus',
  component: AccountStatus,
  subcomponents: { AccountChoice, RepeatAccount, SignInButton, TestButton },
  args: { account },
};

export const Enabled = {};
export const Disabled = { args: { account: { ...account, enabled: false } } };
export const NeedsSignIn = {
  args: { account: { ...account, authKind: 'cli_login' } },
};
export const Ok = {
  args: { account: { ...account, lastVerifiedAt: Date.now() } },
};
export const FailingLogin = {
  args: { account: { ...failure, authKind: 'cli_login' } },
};

/** @type {StoryObj<typeof AccountStatus>} */
export const Failing = {
  args: { account: failure },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.hover(canvas.getByText('Error'));
    const tooltip = await within(canvasElement.ownerDocument.body).findByRole(
      'tooltip'
    );
    await expect(tooltip).toHaveTextContent(failure.lastError);
    await expect(tooltip).toHaveTextContent(dateTime(failure.lastErrorAt));
    await expect(tooltip).toHaveTextContent('Test the credential');
  },
};

/** @type {StoryObj<typeof AccountStatus>} */
export const InTable = {
  args: { account: { ...failure, weight: 1, share: 0, lastUsedAt: null } },
  render: args =>
    html`<${DataTable} caption="Accounts" columns=${ACCOUNT_COLUMNS}>
      <${AccountRow}
        ...${args}
        reload=${fn()}
        onLogin=${fn()}
        onReplace=${fn()}
        onSettings=${fn()}
      />
    <//>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const cells = canvas.getAllByRole('cell');
    await expect(cells[0]).toHaveTextContent('Error');
    await expect(cells[3]).toHaveTextContent(/^never$/);
    await expect(
      canvas.getAllByRole('button', { name: 'Test Work' })
    ).toHaveLength(1);
  },
};

const login = {
  ...account,
  authKind: 'cli_login',
  lastVerifiedAt: Date.now(),
  lastUsedAt: null,
};

/** @type {StoryObj<typeof AccountStatus>} */
export const Verified = {
  args: { account: login },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Connected')).toBeVisible();
    await expect(canvas.queryByText('Sign in')).toBeNull();
  },
};

/** @type {StoryObj<typeof AccountStatus>} */
export const CoolingDown = {
  args: {
    account: {
      ...login,
      lastErrorClass: 'auth',
      lastError: 'Sign-in expired',
      cooldownUntil: Date.now() + 3600000,
    },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('Sign in')).toBeNull();
    await userEvent.hover(canvas.getByText('Limit reached'));
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(dateTime(args.account.cooldownUntil));
  },
};

/** @type {StoryObj<typeof AccountStatus>} */
export const OperationalFailures = {
  render: args =>
    html`<div>
      ${[
        ['limit', 'Rate limited'],
        ['limit', 'Usage limit reached'],
        ['network', 'Network timeout'],
        ['cli', 'CLI not installed'],
        ['other', 'Unexpected response'],
      ].map(
        ([lastErrorClass, lastError]) =>
          html`<${AccountStatus}
            ...${args}
            account=${{ ...login, lastErrorClass, lastError }}
          />`
      )}
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByText('Error')).toHaveLength(5);
    await expect(canvas.queryByText('Sign in')).toBeNull();
  },
};

/** @type {StoryObj<typeof AccountStatus>} */
export const LongError = {
  args: {
    account: {
      ...failure,
      lastErrorClass: 'other',
      lastError: 'x'.repeat(2000),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText('Error details'));
    await expect(
      canvas.getByRole('region', { name: 'Error for Work' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof AccountStatus>} */
export const RepeatWithAccount = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ accounts: [account] });
    return () => get.mockRestore();
  },
  render: () =>
    html`<${RepeatAccount}
      job=${{ provider: account.provider, accountId: account.id }}
      choice=${{}}
    />`,
  play: async ({ canvas }) => {
    const option = await canvas.findByRole('option', { name: 'Work' });
    await expect(option).toBeVisible();
    await expect(canvas.getByRole('combobox', { name: 'Account' })).toHaveValue(
      account.id
    );
  },
};
