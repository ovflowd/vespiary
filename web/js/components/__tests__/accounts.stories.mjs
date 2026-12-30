import { expect, fn, userEvent, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { AccountsPanel } from '../../pages/accounts.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const account = {
  id: 'ac_1',
  label: 'Work',
  provider: 'claude',
  enabled: true,
  weight: 1,
  authKind: 'api_key',
  secret: { set: true, fingerprint: 'a1b2c3d4' },
  lastVerifiedAt: Date.now(),
  lastUsedAt: null,
};
let accounts = [account];
let usedPercent = 41;
let events = new EventTarget();

/** Tells the page that the accounts changed. */
const signal = () => {
  const type = 'data.changed';
  const data = JSON.stringify({ type, data: { area: 'account' } });
  events.dispatchEvent(new MessageEvent(type, { data }));
};

/**
 * What the account used of its session limit.
 *
 * @returns {{ limits: unknown[] }} The answer of GET /usage/limits
 */
const limits = () => ({
  limits: [
    {
      accountId: account.id,
      windows: [
        {
          kind: 'session',
          usedPercent,
          resetsAt: Date.now() + 3 * HOUR,
          windowMinutes: 300,
          observedAt: Date.now(),
        },
      ],
    },
  ],
});

/** @type {Meta<typeof AccountsPanel>} */
export default {
  title: 'Pages/Accounts',
  component: AccountsPanel,
  beforeEach: () => {
    const { get, stream } = api;
    accounts = [account];
    usedPercent = 41;
    events = Object.assign(new EventTarget(), { close: fn() });
    api.stream = () => /** @type {EventSource} */ (events);
    api.get = async url => {
      if (url === '/accounts') {
        return { accounts };
      }
      return url === '/usage/limits' ? limits() : { tools: [] };
    };
    connectLive();
    return () => {
      disconnectLive();
      Object.assign(api, { get, stream });
    };
  },
};

/**
 * The signal of a change made elsewhere: the CLI, a job that ran into its
 * limit, another member of the cluster.
 *
 * @type {StoryObj<typeof AccountsPanel>}
 */
export const ChangedElsewhere = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const row = await canvas.findByRole('row', { name: /Work/ });
    await expect(within(row).getByText('Connected')).toBeVisible();
    await within(row).findByText('41%');
    const replace = { name: 'Replace key for Work' };
    // Icons without room beside Remove are under More.
    if (!canvas.queryByRole('button', replace)) {
      await userEvent.click(within(row).getByRole('button', { name: 'More' }));
    }
    await userEvent.click(canvas.getByRole('button', replace));
    const dialog = await within(document.body).findByRole('dialog');
    const secret = within(dialog).getByLabelText(/^New API key/);
    await userEvent.type(secret, 'typed');

    usedPercent = 100;
    signal();
    await within(row).findByText('100%', {}, { timeout: 1000 });

    accounts = [{ ...account, enabled: false }];
    signal();
    await within(row).findByText('Disabled', {}, { timeout: 1000 });
    // A disabled account shows no limits.
    await expect(within(row).queryByText('100%')).toBeNull();
    await expect(secret).toHaveValue('typed');
  },
};

/**
 * An account added elsewhere takes its place above the others; the focus stays
 * on the button of its own account.
 *
 * @type {StoryObj<typeof AccountsPanel>}
 */
export const AddedElsewhere = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const remove = await canvas.findByRole('button', { name: 'Remove Work' });
    remove.focus();

    accounts = [{ ...account, id: 'ac_2', label: 'Added' }, account];
    signal();

    await canvas.findByRole('row', { name: /Added/ }, { timeout: 1000 });
    await expect(
      canvas.getByRole('button', { name: 'Remove Work' })
    ).toHaveFocus();
  },
};
