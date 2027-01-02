import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { status } from '../../lib/status.mjs';
import { ACCOUNT_COLUMNS } from '../../pages/accounts.mjs';
import {
  AccountSettings,
  ReplaceSecret,
} from '../../pages/accounts/account-dialogs.mjs';
import { AccountRow } from '../../pages/accounts/account-row.mjs';
import { IntegrationsPage, LoginScope } from '../../pages/integrations.mjs';
import { RowCards } from '../row-cards.mjs';
import layout from './story-layout.module.css';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const HOUR = 3_600_000;
const done = fn();
const account = {
  id: 'a1',
  label: 'Work',
  provider: 'codex',
  enabled: true,
  weight: 3,
  share: 75,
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
const missingCodex = {
  tools: [
    {
      id: 'codex',
      installed: false,
      canInstall: false,
      command: null,
      message: 'Fix providers.codex.command on this node or reset it to codex.',
    },
  ],
};

/**
 * The name, the state and the buttons are in view together, with nothing
 * behind a scroll to the side.
 *
 * @param {HTMLElement} canvas - The story
 * @returns {Promise<void>}
 */
const fits = async canvas => {
  const wrap = /** @type {HTMLElement} */ (canvas.querySelector('.table-wrap'));
  await expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth);
};

/** @type {Meta<typeof AccountRow>} */
export default {
  title: 'Data/AccountRow',
  component: AccountRow,
  beforeEach: ({ parameters }) => {
    // LoginTool shares in-flight requests across mounts. Resolve this read
    // immediately so the next story can use its own fixture.
    const read = api.get;
    const get = spyOn(api, 'get').mockImplementation((path, options) =>
      path === '/login-tools'
        ? Promise.resolve(parameters.loginTools ?? { tools: [] })
        : read(path, options)
    );
    return () => get.mockRestore();
  },
  args: {
    account,
    reload: fn(),
    onReplace: fn(),
    onLogin: fn(),
    onSettings: fn(),
  },
  render: args =>
    html`<${RowCards} card caption="Accounts" columns=${ACCOUNT_COLUMNS}>
      <${AccountRow} ...${args} />
    <//>`,
};

/** @type {StoryObj<typeof AccountRow>} */
export const SignedIn = {
  args: { windows: [weekly] },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByText('a1')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: /^Sign in to / })
    ).toBeNull();
    await fits(canvasElement);
    await expect(canvas.getByText('3.0%')).toBeVisible();
    await expect(canvas.getByText('resets in 5 d')).toBeVisible();
    const meter = canvas.getByRole('progressbar', { name: '7d' });
    meter.scrollIntoView({ block: 'center', inline: 'center' });
    await userEvent.hover(meter);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(/As of .+ · Reset .+/);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Sign in again to Work' })
    );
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
  play: async ({ canvas, canvasElement }) => {
    await fits(canvasElement);
    const used = canvas.getByText('never');
    const table = /** @type {HTMLElement} */ (used.closest('.row-cards'));
    const narrow = table.clientWidth < 40 * 16;
    if (narrow) {
      await expect(used).toBeVisible();
    }
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const NeedsSignIn = {
  args: { account: { ...account, lastVerifiedAt: null } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByRole('button', { name: /^Sign in to / })
    ).toHaveClass('primary', 'icon');
    await expect(
      canvas.queryByRole('button', { name: /Sign in again/ })
    ).toBeNull();
    await fits(canvasElement);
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

/**
 * At a laptop's width, with everything a row can have to say: the actions
 * stay in the card.
 *
 * @type {StoryObj<typeof AccountRow>}
 */
export const WrongProgram = {
  args: {
    account: { ...account, lastErrorClass: 'auth', lastError: 'Expired' },
    windows: [weekly, { ...weekly, kind: 'session', windowMinutes: 300 }],
  },
  parameters: { loginTools: missingCodex },
  render: args =>
    html`<div class=${layout.overviewFrame}>
      <${RowCards} card caption="Accounts" columns=${ACCOUNT_COLUMNS}>
        <${AccountRow} ...${args} />
      <//>
    </div>`,
  play: async ({ canvas, canvasElement }) => {
    const notice = await canvas.findByText('Program not found');
    await expect(notice).toBeVisible();
    await expect(api.get).toHaveBeenCalledWith('/login-tools');
    await expect(canvas.queryByText(/providers\.codex/)).toBeNull();
    await expect(
      canvas.getByRole('link', { name: 'Change it in Settings' })
    ).toHaveAttribute('href', '#/settings/providers/codex');
    await expect(
      canvas.getByRole('button', { name: 'Sign in to Work' })
    ).toBeVisible();
    await fits(canvasElement);
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const Failing = {
  args: {
    account: {
      ...account,
      authKind: 'api_key',
      secret: { set: true, fingerprint: 'a91f3c' },
      lastErrorClass: 'auth',
      lastError: 'Invalid key',
    },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Error')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /^Sign in/ })).toBeNull();
    await fits(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Replace key for Work' })
    );
    await expect(args.onReplace).toHaveBeenCalledWith(args.account);
  },
};

/**
 * The key's fingerprint is where it is compared with the next one.
 *
 * @type {StoryObj<typeof AccountRow>}
 */
export const ReplacingKey = {
  render: () =>
    html`<${ReplaceSecret}
      account=${Failing.args?.account}
      onDone=${done}
      onCancel=${fn()}
    />`,
  play: async ({ canvas }) => {
    const field = canvas.getByLabelText(/New API key/);
    await expect(field).toHaveAccessibleDescription(/a91f3c/);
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
    await expect(
      canvas.queryByRole('button', { name: /^Sign in to / })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const Share = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('75% of runs')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Weight of Work: 3' })
    );
    await expect(args.onSettings).toHaveBeenCalledWith(account);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Account settings for Work' })
    );
    await expect(args.onSettings).toHaveBeenCalledTimes(2);
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const ChangingWeight = {
  render: () =>
    html`<${AccountSettings}
      account=${account}
      onDone=${done}
      onCancel=${fn()}
    />`,
  play: async ({ canvasElement }) => {
    done.mockClear();
    const canvas = within(canvasElement);
    const patch = api.patch;
    const send = fn(async (_path, body) => ({ ...account, ...body }));
    api.patch = /** @type {typeof api.patch} */ (send);
    try {
      const field = canvas.getByRole('spinbutton', { name: 'Weight' });
      await expect(field).toHaveValue(3);
      await expect(field).toHaveAccessibleDescription(/pinned runs only/);
      await userEvent.clear(field);
      await userEvent.type(field, '0');
      await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(done).toHaveBeenCalledOnce());
      await expect(send).toHaveBeenCalledExactlyOnceWith('/accounts/a1', {
        weight: 0,
      });
    } finally {
      api.patch = patch;
    }
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const PinnedRunsOnly = {
  args: { account: { ...account, weight: 0, share: 0 } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('pinned only')).toBeVisible();
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const UsageLimited = {
  args: {
    account: {
      ...account,
      share: 0,
      cooldownUntil: Date.now() + HOUR,
      lastErrorClass: 'limit',
      lastError: 'usage limit: hit your weekly limit',
    },
    windows: [{ ...weekly, usedPercent: 100 }],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Limit reached')).toBeVisible();
    await expect(canvas.getByText('0% of runs')).toBeVisible();
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const NetworkFailure = {
  args: {
    account: {
      ...account,
      lastErrorClass: 'network',
      lastError: 'Connection interrupted',
    },
  },
  play: async ({ canvas, args }) => {
    const button = canvas.getByRole('button', {
      name: 'Sign in again to Work',
    });
    await expect(button).not.toHaveClass('primary');
    await userEvent.click(button);
    await expect(args.onLogin).toHaveBeenCalledWith(args.account);
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const PendingReview = {
  args: { onReview: fn().mockResolvedValue(true) },
  play: async ({ canvas, args }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Review terms for Work' })
    );
    await expect(args.onReview).toHaveBeenCalled();
    await expect(canvas.queryByRole('button', { name: /^Sign in/ })).toBeNull();
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const Reader = {
  parameters: { rights: { admin: false, actions: [], projects: null } },
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole('button', { name: /^Sign in/ })).toBeNull();
  },
};

/** @type {StoryObj<typeof AccountRow>} */
export const ClusterLogin = {
  beforeEach: () => {
    const previous = status.value;
    const node = { id: 'one', name: 'Primary' };
    const worker = { id: 'two', name: 'Builder' };
    status.value = /** @type {any} */ ({
      node,
      nodes: { total: 2, list: [node, worker] },
      orchestrator: {
        state: 'needs_login',
        provider: 'codex',
        nodeId: node.id,
        accountId: account.id,
      },
      held: {
        waiting: [{ node: worker, provider: 'claude', signedOut: true }],
      },
    });
    return () => {
      status.value = previous;
    };
  },
  render: args =>
    html`<div class="stack">
      <${LoginScope} /><${RowCards}
        card
        caption="Accounts"
        columns=${ACCOUNT_COLUMNS}
        ><${AccountRow} ...${args}
      /><//>
    </div>`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/orchestrator on Primary/)).toBeVisible();
    await expect(canvas.getByText(/signed out on Builder/)).toBeVisible();
    await expect(
      canvas.getByText('vespiary accounts login claude/default')
    ).toBeVisible();
    await expect(
      canvas.getByText('vespiary accounts add claude --cli-login --login')
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /^Sign in to / })
    ).toHaveClass('primary', 'icon');
  },
};

/**
 * On a phone every button of a card is the same 44px size, and the icons that
 * do not fit beside Remove move into More.
 *
 * @type {StoryObj<typeof AccountRow>}
 */
export const PhoneCards = {
  globals: { viewport: { value: 'compact' } },
  render: args =>
    html`<${RowCards} card caption="Accounts" columns=${ACCOUNT_COLUMNS}>
      <${AccountRow} ...${args} />
      <${AccountRow}
        ...${args}
        account=${{ ...account, id: 'a2', label: 'Key', authKind: 'api_key' }}
      />
    <//>`,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole('button', { name: 'Sign in again to Work' });
    for (const row of canvasElement.querySelectorAll('tr.agent-account')) {
      const buttons = [...row.querySelectorAll('button:not(.badge)')].filter(
        button => button.checkVisibility()
      );
      for (const button of buttons) {
        const box = button.getBoundingClientRect();
        await expect(box.height).toBe(44);
        await expect(box.width).toBeGreaterThanOrEqual(44);
      }
      const actions = /** @type {HTMLElement} */ (
        row.querySelector('.card-action-row')
      );
      await expect(actions.scrollWidth).toBeLessThanOrEqual(
        actions.clientWidth
      );
    }
    // Signed in, both rows have more actions than a phone shows.
    for (const more of canvas.getAllByRole('button', { name: 'More' })) {
      await expect(more).toBeVisible();
    }
  },
};

let inventory = Promise.withResolvers();

/** @type {StoryObj<typeof AccountRow>} */
export const InventoryRetry = {
  beforeEach: () => {
    inventory = Promise.withResolvers();
    const key = 'vespiary.integrations.view';
    const previous = localStorage.getItem(key);
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/integrations'
        ? inventory.promise
        : {
            accounts: [account, { ...account, id: 'a2', label: 'Personal' }],
            tools: [],
            nodes: [],
            limits: [],
            providers: [],
          }
    );
    return () => {
      get.mockRestore();
      if (previous === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, previous);
      }
    };
  },
  render: () => html`<${IntegrationsPage} section="agents" />`,
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: 'Test Work' });
    await expect(canvas.queryByRole('button', { name: /^Sign in/ })).toBeNull();
    // The rows can show before the page asks for its inventory.
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/integrations', expect.anything())
    );
    inventory.reject(new Error('Inventory unavailable'));
    await canvas.findByText('Inventory unavailable');
    await expect(canvas.queryByRole('button', { name: /^Sign in/ })).toBeNull();
    inventory = Promise.withResolvers();
    inventory.resolve({
      integrations: [
        { group: 'agent', kind: 'codex', ref: account.id },
        { group: 'agent', kind: 'codex', ref: 'a2', acceptance: true },
      ],
    });
    await userEvent.click(canvas.getByRole('button', { name: 'Try again' }));
    await canvas.findByRole('button', { name: 'Review terms for Work' });
    await expect(
      canvas.queryByRole('button', { name: /Sign in.* to Work/ })
    ).toBeNull();
    await expect(
      canvas.getByRole('button', { name: 'Sign in again to Personal' })
    ).toBeVisible();
  },
};
