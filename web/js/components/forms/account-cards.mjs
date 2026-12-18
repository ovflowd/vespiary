import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { Icon } from '../icons.mjs';
import { IntegrationIcon } from '../integration-icon.mjs';
import { ItemCard } from '../item-card.mjs';
import { LoginTool } from '../login-tool.mjs';
import { Badge, Card, ErrorNotice, Loaded } from '../ui.mjs';
import { AccountForm } from './account-form.mjs';

/** @import { Markup, Tone } from '../../types.d.ts' */

/**
 * Where an account stands, as far as the dashboard can tell: signed in once
 * it has worked, needing a sign-in when it has not or its last run failed
 * and it can sign in here.
 *
 * @param {any} account - An entry of GET /accounts
 * @returns {{ text: string, tone: Tone, signIn: boolean }} The badge, and
 * whether to offer "Sign in"
 */
export const accountState = account => {
  const guided = canSignIn(account);
  if (!account.enabled) {
    return { text: 'disabled', tone: 'neutral', signIn: false };
  }

  if (account.lastError) {
    return guided
      ? { text: 'needs sign-in', tone: 'warn', signIn: true }
      : { text: 'failing', tone: 'danger', signIn: false };
  }

  if (account.lastUsedAt || (account.secret?.set && !guided)) {
    return { text: 'signed in', tone: 'ok', signIn: false };
  }

  return guided
    ? { text: 'needs sign-in', tone: 'warn', signIn: true }
    : { text: 'not used yet', tone: 'neutral', signIn: false };
};

/**
 * The accounts added so far, as cards: the provider's icon, the label, how
 * it signs in and where it stands, with "Sign in" on those that need it.
 *
 * @param {{ accounts: any[], onSignIn: (account: any) => void }} props - The
 * accounts (GET /accounts) and what opens a sign-in
 * @returns {Markup} The cards
 */
export const AccountCards = ({ accounts, onSignIn }) =>
  html`<div class="grid" role="list" aria-label="Accounts">
    ${accounts.map(account => {
      const state = accountState(account);

      return html`<div role="listitem" key=${account.id}>
        <${ItemCard}
          title=${html`<span class="with-icon"
            ><${IntegrationIcon}
              kind=${account.provider}
              size="small"
            />${account.label}</span
          >`}
          subtitle=${`${providerLabel(account.provider)} · ${AUTH_KIND_LABELS[account.authKind] ?? account.authKind}`}
          aside=${html`<${Badge} tone=${state.tone}>${state.text}<//>`}
        >
          <${LoginTool} id=${account.provider} />
          ${
            state.signIn
              ? html`<div class="row end">
                  <button
                    type="button"
                    class="small"
                    aria-label=${`Sign ${account.label} in`}
                    onClick=${() => onSignIn(account)}
                  >
                    <${Icon} name="login" />Sign in
                  </button>
                </div>`
              : null
          }
        <//>
      </div>`;
    })}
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
    <${Loaded} loading=${accounts.loading} empty=${false} fallback=${null}>
      ${list.length > 0 ? html`<${AccountCards} accounts=${list} onSignIn=${onSignIn} />` : null}
      <${AddAccount}
        count=${list.length}
        provider=${provider}
        onDone=${onDone}
        onCancel=${onCancel}
      />
    <//>
  </div>`;
};
