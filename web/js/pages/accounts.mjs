import { useState } from 'preact/hooks';

import { Modal } from '../components/dialog.mjs';
import { AccountForm } from '../components/forms/account-form.mjs';
import { Icon } from '../components/icons.mjs';
import { useRecords } from '../components/pagination.mjs';
import { ProviderStatus } from '../components/providers.mjs';
import { Skeleton } from '../components/skeleton.mjs';
import {
  ACTIONS_COLUMN,
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  SectionHeader,
} from '../components/ui.mjs';
import { useWindowsByAccount } from '../components/usage-windows.mjs';
import { api } from '../lib/api.mjs';
import { PROVIDERS } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { canSignIn } from '../lib/login.mjs';
import { href, location } from '../lib/router.mjs';
import { ReplaceSecret } from './accounts/account-dialogs.mjs';
import { AccountRow } from './accounts/account-row.mjs';
import { SignIn } from './accounts/sign-in.mjs';

/** @import { Markup } from '../types.d.ts' */

export const ACCOUNT_COLUMNS = [
  'Account',
  'Provider',
  'Credential',
  'State',
  'Weight',
  'Usage limits',
  'Last used',
  ACTIONS_COLUMN,
];

/**
 * @typedef {object} AccountDialogsProps
 * @property {boolean} adding - Whether the add dialog is open
 * @property {any} replacing - The account whose credential is replaced
 * @property {any} loggingIn - The account being signed in
 * @property
 * {(dialog: { adding?: boolean, replacing?: any, loggingIn?: any }) => void}
 * open - Opens a dialog, or closes them all with `{}`
 * @property {() => Promise<void>} reload - Reloads the accounts
 */

/**
 * The add, replace-credential and sign-in dialogs.
 *
 * @param {AccountDialogsProps} props - Which dialog is open and with what, an
 * opener and a reload
 * @returns {Markup} The dialogs
 */
const AccountDialogs = ({ adding, replacing, loggingIn, open, reload }) => {
  /** Closes every dialog. */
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
  /** Closes the replace dialog and reloads. */
  const replaced = () => {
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
      ${replacing ? html`<${ReplaceSecret} account=${replacing} onDone=${replaced} onCancel=${close} />` : null}
    <//>
    <${Modal}
      open=${Boolean(loggingIn)}
      title=${`Sign ${loggingIn?.label ?? ''} in`}
      onClose=${close}
      focusTitle=${true}
    >
      ${loggingIn ? html`<${SignIn} account=${loggingIn} onClose=${close} onDone=${() => void reload()} />` : null}
    <//>`;
};

/**
 * Give a single account's Manage view a way back to its peers.
 * @param {{selected:boolean, onAdd:()=>void}} props - Current view and add action
 * @returns {Markup} Actions and explanation of automatic selection
 */
const AccountsHeader = ({ selected, onAdd }) =>
  html`<${SectionHeader}
    description="Credentials the agents run with. Automatic selection favors higher weights and more usage left. Shares exclude limited accounts. Set weight to 0 for pinned runs only."
  >
    ${selected ? html`<a class="button" href=${href('/integrations/agents')}>All accounts</a>` : null}
    <button type="button" class="primary" onClick=${onAdd}>
      <${Icon} name="plus" />Add account
    </button>
  <//>`;

/**
 * Credentials the agents run with, grouped by provider, and the CLIs installed
 * on this node: the Agents section of the Integrations page.
 *
 * @returns {Markup} The panel
 */
export const AccountsPanel = () => {
  const accounts = useResource(signal => api.get('/accounts', { signal }), []);
  const windows = useWindowsByAccount();
  const [dialog, setDialog] = useState(
    /** @type {{ adding?: boolean, replacing?: any, loggingIn?: any }} */ ({})
  );
  /** @type {any[]} */
  const list = accounts.data?.accounts ?? [];
  const sorted = PROVIDERS.flatMap(provider =>
    list.filter(account => account.provider === provider.id)
  );
  const selected = list.find(
    account => account.id === location.value.query.get('account')
  );
  const { items, anchor, footer } = useRecords(
    selected ? [selected] : sorted,
    '',
    accounts.loading
  );

  return html`<div class="stack">
    <${AccountsHeader}
      selected=${Boolean(selected)}
      onAdd=${() => setDialog({ adding: true })}
    />
    <${ErrorNotice} error=${accounts.error} retry=${accounts.reload} />
    <${Loaded}
      loading=${accounts.loading}
      skeleton=${html`<${Skeleton} />`}
      empty=${sorted.length === 0}
      fallback=${html`<${Card}><${Empty} title="No accounts yet">Add an API key or an OAuth token, or sign in on the node.<//><//>`}
    >
      ${anchor}<${DataTable}
        class="card flush table-wrap"
        caption="Accounts"
        columns=${ACCOUNT_COLUMNS}
      >
        ${items.map(
          account =>
            html`<${AccountRow}
              key=${account.id}
              account=${account}
              accounts=${list}
              windows=${windows.get(account.id)}
              reload=${accounts.reload}
              onReplace=${(/** @type {any} */ replacing) => setDialog({ replacing })}
              onLogin=${(/** @type {any} */ loggingIn) => setDialog({ loggingIn })}
            />`
        )} <//
      >${footer}
    <//>
    <${ProviderStatus} />
    <${AccountDialogs}
      adding=${Boolean(dialog.adding)}
      replacing=${dialog.replacing}
      loggingIn=${dialog.loggingIn}
      open=${setDialog}
      reload=${accounts.reload}
    />
  </div>`;
};
