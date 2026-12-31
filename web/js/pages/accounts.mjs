import { useState } from 'preact/hooks';

import { testCredential } from '../components/account-status.mjs';
import { Modal } from '../components/dialog.mjs';
import { AccountForm } from '../components/forms/account-form.mjs';
import { Icon } from '../components/icons.mjs';
import { ProviderStatus } from '../components/providers.mjs';
import { RowCards } from '../components/row-cards.mjs';
import { Card } from '../components/ui/card.mjs';
import { ACTIONS_COLUMN, SELECT_COLUMN } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { SectionHeader } from '../components/ui/section-header.mjs';
import { useWindowsByAccount } from '../components/usage-windows.mjs';
import { PROVIDERS } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { useListActions, testCommand } from '../lib/list-actions.mjs';
import { canSignIn } from '../lib/login.mjs';
import { useAccounts } from '../lib/resources.mjs';
import { useRecords } from '../lib/use-pagination.mjs';
import {
  AccountSettings,
  enableAccount,
  ReplaceSecretDialog,
} from './accounts/account-dialogs.mjs';
import { AccountRow } from './accounts/account-row.mjs';
import { NodeAgents } from './accounts/node-agents.mjs';
import { SignIn } from './accounts/sign-in/dialog.mjs';

/** @import { Markup } from '../types.d.ts' */

export const ACCOUNT_COLUMNS = [
  'Account',
  'State',
  'Weight',
  'Usage limits',
  { label: 'Last used', class: 'wide-only' },
  ACTIONS_COLUMN,
];

/**
 * @typedef {object} AccountDialogsProps
 * @property {boolean} adding - Whether the add dialog is open
 * @property {any} replacing - The account whose credential is replaced
 * @property {any} loggingIn - The account being signed in
 * @property {any} editing - The account whose settings change
 * @property
 * {(dialog: { adding?: boolean, replacing?: any, loggingIn?: any, editing?: any }) => void}
 * open - Opens a dialog, or closes them all with `{}`
 * @property {() => Promise<void>} reload - Reloads the accounts
 */

/**
 * The add, replace-credential, sign-in and account settings dialogs.
 *
 * @param {AccountDialogsProps} props - Which dialog is open and with what, an
 * opener and a reload
 * @returns {Markup} The dialogs
 */
const AccountDialogs = ({
  adding,
  replacing,
  loggingIn,
  editing,
  open,
  reload,
}) => {
  /** Closes every dialog.
   * @returns {void} No value
   */
  const close = () => open({});
  /** @param {any} account - The account just added */
  const added = account => {
    open(
      account?.authKind === 'cli_login' && canSignIn(account)
        ? { loggingIn: account }
        : {}
    );
    void reload();
  };
  /** Closes the dialog and shows the saved account. */
  const changed = () => {
    close();
    void reload();
  };

  return html`<${Modal}
      open=${adding}
      title="Add an account"
      onClose=${close}
      wide=${true}
    >
      ${adding ? html`<${AccountForm} onDone=${added} onCancel=${close} />` : null}
    <//>
    <${ReplaceSecretDialog}
      account=${replacing}
      onClose=${close}
      onDone=${changed}
    />
    <${Modal}
      open=${Boolean(editing)}
      title=${`Account settings for ${editing?.label ?? ''}`}
      onClose=${close}
    >
      ${editing ? html`<${AccountSettings} account=${editing} onDone=${changed} onCancel=${close} />` : null}
    <//>
    <${Modal}
      open=${Boolean(loggingIn)}
      title=${`Sign in to ${loggingIn?.label ?? ''}`}
      onClose=${close}
      focusTitle=${true}
    >
      ${loggingIn ? html`<${SignIn} account=${loggingIn} onClose=${close} onDone=${() => void reload()} />` : null}
    <//>`;
};

/**
 * @param {any[]} list - Entries of GET /accounts
 * @returns {any[]} The same, one provider's after the other's
 */
const byProvider = list =>
  PROVIDERS.flatMap(provider =>
    list.filter(account => account.provider === provider.id)
  );

/**
 * @param {any[]} rows - Every account
 * @param {() => Promise<void>} reload - Loads them again
 * @param {any[]} page - The ones shown
 * @returns {ReturnType<typeof useListActions>} Controls for the selected ones
 */
const useAccountActions = (rows, reload, page) =>
  useListActions(rows, commands, reload, { page });

/**
 * @param {{ reviews?: Map<string, (() => Promise<boolean>) | undefined> }} props
 * Outstanding terms by account
 * @returns {Markup} The CLIs of this node, then those of its satellites
 */
const AgentClis = ({ reviews }) =>
  html`<${ProviderStatus} /> <${NodeAgents} reviews=${reviews} />`;

/**
 * Credentials the agents run with, grouped by provider, and the CLIs installed
 * on this node and its satellites: the Agents section of the Integrations page.
 *
 * @param {{reviews?: Map<string, (() => Promise<boolean>) | undefined>}} props - Known accounts and any outstanding terms
 * @returns {Markup} The panel
 */
export const AccountsPanel = ({ reviews } = {}) => {
  const accounts = useAccounts();
  const windows = useWindowsByAccount();
  const [dialog, setDialog] = useState(
    /** @type {{ adding?: boolean, replacing?: any, loggingIn?: any, editing?: any }} */ ({})
  );
  const sorted = byProvider(accounts.data?.accounts ?? []);
  const { items, anchor, footer } = useRecords(sorted, '', accounts.loading);

  const bulk = useAccountActions(sorted, accounts.reload, items);
  return html`<div class="stack">
    <${SectionHeader}
      description="Credentials the agents run with. When a provider has several, automatic runs are divided by weight and by the usage each has left. Work moves off an account that is close to its limit, and waits for the reset when none has room."
    >
      <button
        type="button"
        class="small primary"
        onClick=${() => setDialog({ adding: true })}
      >
        <${Icon} name="plus" />Add account
      </button>
    <//>
    <${ErrorNotice} error=${accounts.error} retry=${accounts.reload} />
    <${Loaded}
      empty=${!accounts.loading && sorted.length === 0}
      fallback=${html`<${Card}><${Empty} title="No accounts yet">Add an API key or an OAuth token, or sign in on the node.<//><//>`}
    >
      ${anchor}${bulk.bar}<${RowCards}
        busy=${accounts.loading}
        card=${true}
        footer=${footer}
        caption="Accounts"
        columns=${[bulk.active ? SELECT_COLUMN : null, ...ACCOUNT_COLUMNS]}
      >
        ${items.map(
          account =>
            html`<${AccountRow}
              key=${account.id}
              ...${{ active: bulk.active, check: bulk.check(account) }}
              account=${account}
              onReview=${reviews?.has(account.id) ? reviews.get(account.id) : null}
              windows=${windows.get(account.id)}
              reload=${accounts.reload}
              onReplace=${(/** @type {any} */ replacing) => setDialog({ replacing })}
              onLogin=${(/** @type {any} */ loggingIn) => setDialog({ loggingIn })}
              onSettings=${(/** @type {any} */ editing) => setDialog({ editing })}
            />`
        )}
      <//>
    <//>
    <${AgentClis} reviews=${reviews} />
    <${AccountDialogs}
      adding=${Boolean(dialog.adding)}
      replacing=${dialog.replacing}
      loggingIn=${dialog.loggingIn}
      editing=${dialog.editing}
      open=${setDialog}
      reload=${accounts.reload}
    />
  </div>`;
};

/** @import {Command} from '../lib/list-actions.mjs' */
/** @param {boolean} enabled - Desired state
 * @returns {Command} Existing account patch */
function enabledAction(enabled) {
  return {
    label: enabled ? 'Enable' : 'Disable',
    icon: enabled ? 'play' : 'pause',
    /** @param {any} row - Account
     * @returns {boolean} Whether it will change */
    eligible: row => Boolean(row.enabled) !== enabled,
    /** @param {any} row - Account
     * @returns {Promise<unknown>} Update the selected account */
    apply: row => enableAccount(row.id, enabled),
  };
}

const commands = [
  testCommand(testCredential),
  enabledAction(true),
  enabledAction(false),
];
