import { useState } from 'preact/hooks';

import { testCredential } from '../components/account-status.mjs';
import { Modal } from '../components/dialog.mjs';
import { AccountForm } from '../components/forms/account-form.mjs';
import { Icon } from '../components/icons.mjs';
import { ProviderStatus } from '../components/providers.mjs';
import { RowCards } from '../components/row-cards.mjs';
import { Card } from '../components/ui/card.mjs';
import { ACTIONS_COLUMN } from '../components/ui/data-table.mjs';
import { Empty } from '../components/ui/empty.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { Loaded } from '../components/ui/loaded.mjs';
import { SectionHeader } from '../components/ui/section-header.mjs';
import { useWindowsByAccount } from '../components/usage-windows.mjs';
import { api } from '../lib/api.mjs';
import { PROVIDERS } from '../lib/constants.mjs';
import { html } from '../lib/html.mjs';
import { useListActions, testCommand } from '../lib/list-actions.mjs';
import { canSignIn } from '../lib/login.mjs';
import { useRecords } from '../lib/use-pagination.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ChangeWeight, ReplaceSecret } from './accounts/account-dialogs.mjs';
import { AccountRow } from './accounts/account-row.mjs';
import { SignIn } from './accounts/sign-in/dialog.mjs';

/** @import { Markup, Resource } from '../types.d.ts' */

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
 * @property {any} weighing - The account whose weight changes
 * @property
 * {(dialog: { adding?: boolean, replacing?: any, loggingIn?: any, weighing?: any }) => void}
 * open - Opens a dialog, or closes them all with `{}`
 * @property {() => Promise<void>} reload - Reloads the accounts
 */

/**
 * The add, replace-credential, sign-in and weight dialogs.
 *
 * @param {AccountDialogsProps} props - Which dialog is open and with what, an
 * opener and a reload
 * @returns {Markup} The dialogs
 */
const AccountDialogs = ({
  adding,
  replacing,
  loggingIn,
  weighing,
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
    <${Modal}
      open=${Boolean(replacing)}
      title=${`Replace the credential of ${replacing?.label ?? ''}`}
      onClose=${close}
    >
      ${replacing ? html`<${ReplaceSecret} account=${replacing} onDone=${changed} onCancel=${close} />` : null}
    <//>
    <${Modal}
      open=${Boolean(weighing)}
      title=${`Weight of ${weighing?.label ?? ''}`}
      onClose=${close}
    >
      ${weighing ? html`<${ChangeWeight} account=${weighing} onDone=${changed} onCancel=${close} />` : null}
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
 * Every account, kept fresh: limits reset and shares move while the page is
 * open.
 *
 * @returns {Resource<any>} The accounts
 */
const useAccounts = () =>
  useResource(signal => api.get('/accounts', { signal }), [], {
    intervalMs: 30_000,
  });

/**
 * Credentials the agents run with, grouped by provider, and the CLIs installed
 * on this node: the Agents section of the Integrations page.
 *
 * @returns {Markup} The panel
 */
export const AccountsPanel = () => {
  const accounts = useAccounts();
  const windows = useWindowsByAccount();
  const [dialog, setDialog] = useState(
    /** @type {{ adding?: boolean, replacing?: any, loggingIn?: any, weighing?: any }} */ ({})
  );
  /** @type {any[]} */
  const list = accounts.data?.accounts ?? [];
  const sorted = byProvider(list);
  const { items, anchor, footer } = useRecords(sorted, '', accounts.loading);

  const bulk = useListActions(sorted, commands, accounts.reload, items);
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
        columns=${ACCOUNT_COLUMNS}
      >
        ${items.map(
          account =>
            html`<${AccountRow}
              check=${bulk.check(account)}
              account=${account}
              windows=${windows.get(account.id)}
              reload=${accounts.reload}
              onReplace=${(/** @type {any} */ replacing) => setDialog({ replacing })}
              onLogin=${(/** @type {any} */ loggingIn) => setDialog({ loggingIn })}
              onWeight=${(/** @type {any} */ weighing) => setDialog({ weighing })}
            />`
        )}
      <//>
    <//>
    <${ProviderStatus} />
    <${AccountDialogs}
      adding=${Boolean(dialog.adding)}
      replacing=${dialog.replacing}
      loggingIn=${dialog.loggingIn}
      weighing=${dialog.weighing}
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
    apply: row =>
      api.patch(`/accounts/${encodeURIComponent(row.id)}`, { enabled }),
  };
}

const commands = [
  testCommand(testCredential),
  enabledAction(true),
  enabledAction(false),
];

/** @param {any[]} list - All accounts
 * @returns {any[]} Provider order */
const byProvider = list =>
  PROVIDERS.flatMap(provider =>
    list.filter(account => account.provider === provider.id)
  );
