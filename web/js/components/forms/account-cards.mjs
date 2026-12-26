import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import {
  accountMethod,
  AccountStatus,
  needsSignIn,
  SignInButton,
  TestButton,
  useAccountState,
} from '../account-status.mjs';
import { Icon } from '../icons.mjs';
import { IntegrationIcon } from '../integration-icon.mjs';
import { ItemCard } from '../item-card.mjs';
import { LoginTool } from '../login-tool.mjs';
import { SkeletonCard } from '../skeleton.mjs';
import { Card } from '../ui/card.mjs';
import { ErrorNotice } from '../ui/error-notice.mjs';
import { Loaded } from '../ui/loaded.mjs';
import { AccountForm } from './account-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * One account: the provider's icon, its name, what it signs in with, where it
 * stands and the button that helps when it does not work.
 *
 * @param {{ account: any, reload: () => void, onSignIn: (account: any) => void }} props - The
 * account (an entry of GET /accounts) and what opens a sign-in
 * @returns {Markup} The card
 */
const AccountCard = ({ account, reload, onSignIn }) => {
  const state = useAccountState(account);

  return html`<${ItemCard}
    class="name-line"
    title=${html`<span class="with-icon"
      ><${IntegrationIcon}
        kind=${account.provider}
        size="small"
      />${account.label}</span
    >`}
    subtitle=${accountMethod(account)}
    aside=${html`<${AccountStatus} account=${account} />`}
  >
    <${LoginTool} id=${account.provider} />
    ${
      state.action &&
      html`<div class="row control-row end">
        ${needsSignIn(account, state) ? html`<${SignInButton} account=${account} onLogin=${onSignIn} />` : html`<${TestButton} account=${account} reload=${reload} />`}
      </div>`
    }
  <//>`;
};

/**
 * The accounts added so far, as cards.
 *
 * @param {{ accounts: any[], reload: () => void, onSignIn: (account: any) => void }} props - The
 * accounts (GET /accounts) and what opens a sign-in
 * @returns {Markup} The cards
 */
export const AccountCards = ({ accounts, onSignIn, reload }) =>
  html`<div class="grid" role="list" aria-label="Accounts">
    ${accounts.map(
      account =>
        html`<div role="listitem" key=${account.id}>
          <${AccountCard}
            account=${account}
            onSignIn=${onSignIn}
            reload=${reload}
          />
        </div>`
    )}
  </div>`;

/**
 * @typedef {object} AddAccountProps
 * @property {number} count - How many accounts there are
 * @property {string} [provider] - The provider the form starts on
 * @property {(account: any) => void} onDone - What to do with the one added
 * @property {() => void} [onCancel] - Cancels the form when it is open from
 * the start
 */

/**
 * The form that adds an account: open when there is none yet, behind an
 * "Add another account" button otherwise, so the accounts already there
 * stand apart from the new one.
 *
 * @param {AddAccountProps} props - The count, the provider and the handlers
 * @returns {Markup} The form or its button
 */
export const AddAccount = ({ count, provider, onDone, onCancel }) => {
  const [open, setOpen] = useState(false);
  /** @param {any} account - The account just added */
  const added = account => {
    setOpen(false);
    onDone(account);
  };

  if (count > 0 && !open) {
    return html`<div class="row">
      <button type="button" onClick=${() => setOpen(true)}>
        <${Icon} name="plus" />Add another account
      </button>
    </div>`;
  }

  return html`<${Card}
    title=${count > 0 ? 'Add another account' : 'Add an account'}
  >
    <${AccountForm}
      provider=${provider}
      onDone=${added}
      onCancel=${count > 0 ? () => setOpen(false) : onCancel}
    />
  <//>`;
};

/**
 * @typedef {object} ProviderAccountsProps
 * @property {string} [provider] - Only this provider's accounts, and the
 * form starts on it
 * @property {(account: any) => void} onSignIn - What opens a sign-in
 * @property {(account: any) => void} onDone - What to do with an account
 * added
 * @property {() => void} [onCancel] - Cancels when there is no account yet
 */

/**
 * The accounts there already as cards, then the form for another one: the
 * accounts step that adding an agent goes through.
 *
 * @param {ProviderAccountsProps} props - The provider and the handlers
 * @returns {Markup} The cards and the form
 */
export const ProviderAccounts = ({ provider, onSignIn, onDone, onCancel }) => {
  const accounts = useResource(signal => api.get('/accounts', { signal }), []);
  /** @type {any[]} */
  const list = (accounts.data?.accounts ?? []).filter(
    (/** @type {any} */ account) => !provider || account.provider === provider
  );

  return html`<div class="stack">
    <${ErrorNotice} error=${accounts.error} retry=${accounts.reload} />
    <${Loaded}
      loading=${accounts.loading}
      skeleton=${html`<${SkeletonCard} grid="grid" label="Loading provider accounts" />`}
      empty=${false}
      fallback=${null}
    >
      ${list.length > 0 ? html`<${AccountCards} accounts=${list} reload=${accounts.reload} onSignIn=${onSignIn} />` : null}
      <${AddAccount}
        count=${list.length}
        provider=${provider}
        onDone=${onDone}
        onCancel=${onCancel}
      />
    <//>
  </div>`;
};
