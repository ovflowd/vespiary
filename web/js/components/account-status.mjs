import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { SECOND_MS } from '../lib/constants.mjs';
import { dateTime } from '../lib/format.mjs';
import { useResource, useTick } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { canSignIn } from '../lib/login.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
import { CheckField, SelectField } from './fields.mjs';
import { Icon } from './icons.mjs';
import { Badge } from './ui.mjs';

/** @import { Markup, Tone } from '../types.d.ts' */

/**
 * Map the server classification to recovery advice.
 * @param {string} failure - Server classification
 * @param {boolean} guided - Whether this provider supports interactive login
 * @returns {{action?:'login'|'test',fix:string}} Recovery advice
 */
const recoveryFor = (failure, guided) => {
  if (failure === 'limit') {
    return { fix: 'Wait for the limit to reset.' };
  }
  if (failure === 'cli') {
    return {
      fix: 'Install the provider CLI on the node, then test again.',
      action: 'test',
    };
  }
  if (failure === 'network') {
    return { fix: 'Check the connection and test again.', action: 'test' };
  }
  if (failure === 'auth') {
    return guided
      ? { fix: 'Sign in again to refresh the credentials.', action: 'login' }
      : {
          fix: 'Test the credential and replace it if rejected.',
          action: 'test',
        };
  }
  return { fix: 'Check the provider and test again.', action: 'test' };
};

/**
 * CLI accounts use a login home, so only stored credentials can be missing
 * independently of the last verification.
 * @param {any} account - Account or integration health summary
 * @returns {boolean | undefined} Credential presence when known
 */
const storedCredential = account => {
  if (account.expiresAt && account.expiresAt <= Date.now()) {
    return false;
  }
  return (
    account.hasSecret ??
    (account.authKind === 'oauth_token' ? account.secret?.set : undefined)
  );
};

/**
 * @param {any} account - Failed account check or run
 * @param {boolean} guided - Whether the account supports interactive login
 * @returns {ReturnType<typeof accountState>} Recovery action and diagnostic
 */
const failingState = (account, guided) => {
  const when = account.lastErrorAt
    ? dateTime(account.lastErrorAt)
    : 'Time unknown';
  const recovery = recoveryFor(account.lastErrorClass, guided);
  return {
    text: 'failing',
    tone: 'danger',
    action: recovery.action,
    detail: account.lastError
      ? `${when} — ${account.lastError}\n${recovery.fix}`
      : recovery.fix,
  };
};

/** @param {any} account - A provider account or integration health summary */
export const accountDisabled = account =>
  account.enabled === false || account.status === 'disabled';

/**
 * Choose the status and the action to offer beside it.
 *
 * @param {any} account - A provider account or integration health summary
 * @returns {{ text: string, tone: Tone, action?: 'login' | 'test', detail?: string }} The status
 */
export const accountState = account => {
  if (accountDisabled(account)) {
    return { text: 'disabled', tone: 'neutral' };
  }

  if (account.cooldownUntil > Date.now()) {
    return {
      text: 'cooldown',
      tone: 'warn',
      detail: `Resets ${dateTime(account.cooldownUntil)}`,
    };
  }

  const guided = account.signIn ?? canSignIn(account);
  const stored = storedCredential(account);
  if (guided && stored === false) {
    return { text: 'needs sign-in', tone: 'warn', action: 'login' };
  }
  if (
    account.lastError ||
    account.lastErrorClass ||
    account.status === 'failing'
  ) {
    return failingState(account, guided);
  }

  if (
    stored ||
    account.status === 'ok' ||
    typeof account.lastVerifiedAt === 'number' ||
    account.connected
  ) {
    return { text: 'ok', tone: 'ok' };
  }

  return guided
    ? { text: 'needs sign-in', tone: 'warn', action: 'login' }
    : { text: 'enabled', tone: 'ok' };
};

/**
 * Use the table's recovery action for both full accounts and health summaries.
 * @param {any} account - Account or integration with guided login capability
 * @param {ReturnType<typeof accountState>} [state] - Already computed badge state
 * @returns {boolean} Whether to prompt for login
 */
export const needsSignIn = (account, state = accountState(account)) =>
  state.action === 'login';

/**
 * @param {any} account - Account to refresh when its cooldown expires
 * @returns {ReturnType<typeof accountState>} Live account state
 */
export const useAccountState = account => {
  const state = accountState(account);
  useTick(state.text === 'cooldown' ? SECOND_MS : undefined);
  return state;
};

/**
 * @typedef {object} AccountStatusProps
 * @property {boolean} [badgeOnly] - The table has a separate actions column
 * @property {any} account - An entry of GET /accounts
 * @property {(account: any) => void} onLogin - Opens the sign-in dialog
 * @property {() => void} reload - Refreshes accounts after a test
 */

/**
 * Open a guided sign-in for this account.
 *
 * @param {Omit<AccountStatusProps, 'reload'>} props - Account and dialog opener
 * @returns {Markup} The button
 */
export const SignInButton = ({ account, onLogin }) =>
  html`<button
    type="button"
    class="small"
    onClick=${() => onLogin(account)}
    aria-label=${`Sign in to ${account.label}`}
  >
    <${Icon} name="login" />Sign in
  </button>`;

/**
 * Check a credential and refresh its status.
 *
 * @param {Omit<AccountStatusProps, 'onLogin'> & {compact?:boolean}} props - Account and reload callback
 * @returns {Markup} The button
 */
export const TestButton = ({ account, reload, compact }) => {
  /** Report the provider response before refreshing the list. */
  const test = async () => {
    const result = await api.post(
      `/accounts/${encodeURIComponent(account.id)}/test`,
      {}
    );
    toast(
      result.detail ??
        (result.ok ? 'The credential works.' : 'The test failed.'),
      result.ok ? 'ok' : 'danger'
    );
    reload();
  };
  return html`<${ActionButton}
    class=${compact ? 'small icon' : 'small'}
    onClick=${test}
    label=${`Test ${account.label}`}
    >${compact ? html`<${Icon} name="check" />` : 'Test'}<//
  >`;
};

/**
 * Show the account's status with its recovery action.
 *
 * @param {AccountStatusProps} props - Account and callbacks
 * @returns {Markup} The badge and optional button
 */
export const AccountStatus = ({ account, onLogin, reload, badgeOnly }) => {
  const state = useAccountState(account);
  const long = (state.detail?.length ?? 0) > 300;
  return html`<div class="row">
    <${Badge} tone=${state.tone} detail=${long ? undefined : state.detail}
      >${state.text}<//
    >
    ${
      long
        ? html`<details>
            <summary>Error details</summary>
            <div
              class="account-error"
              tabindex="0"
              role="region"
              aria-label=${`Error for ${account.label}`}
            >
              ${state.detail}
            </div>
          </details>`
        : null
    }
    ${!badgeOnly && needsSignIn(account, state) ? html`<${SignInButton} account=${account} onLogin=${onLogin} />` : null}
    ${!badgeOnly && state.action === 'test' ? html`<${TestButton} account=${account} reload=${reload} />` : null}
  </div>`;
};
/** @param {{target:any,onChange:(value:any)=>void,inherit?:boolean}} props - Same-provider selection */
export function AccountChoice({ target, onChange, inherit }) {
  const accounts = useResource(signal => api.get('/accounts', { signal }), []);
  const swarm = useResource(
    signal =>
      target.provider
        ? Promise.resolve(null)
        : api.get('/settings/swarm', { signal }),
    [target.provider]
  );
  const provider = target.provider || swarm.data?.value?.provider;
  const options = (accounts.data?.accounts ?? [])
    .filter(
      (/** @type {any} */ a) =>
        a.provider === provider &&
        (!accountDisabled(a) || a.id === target.account)
    )
    .map((/** @type {any} */ a) => ({
      value: a.id,
      label: a.label + (accountDisabled(a) ? ' (disabled)' : ''),
      disabled: accountDisabled(a),
    }));
  if (
    target.account &&
    !options.some((/** @type {any} */ a) => a.value === target.account)
  ) {
    options.push({
      value: target.account,
      label: target.account,
      disabled: true,
    });
  }
  const value =
    target.account ??
    (inherit && target.account === undefined ? 'inherit' : '');
  return html`<${SelectField}
      label="Account"
      value=${value}
      error=${accounts.error?.message}
      options=${[...(inherit ? [{ value: 'inherit', label: 'Use swarm setting' }] : []), { value: '', label: 'Automatic (failover)' }, ...options]}
      onChange=${(/** @type {string} */ id) => onChange({ ...target, account: id === 'inherit' ? undefined : id || null, accountFailover: false })}
    />
    ${target.account && html`<${CheckField} label="Allow failover to another account of this provider" checked=${Boolean(target.accountFailover)} onChange=${(/** @type {boolean} */ accountFailover) => onChange({ ...target, accountFailover })} />`} `;
}
/** @param {{job:any,choice:any}} props - Run-again override */
export function RepeatAccount({ job, choice }) {
  const [target, set] = useState({
    provider: job.provider,
    account: job.accountId ?? null,
    accountFailover: job.metadata?.accountFailover,
  });
  return html`<${AccountChoice}
    target=${target}
    onChange=${(/** @type {any} */ next) => {
      set(next);
      choice.accountId = next.account;
      choice.accountFailover = next.accountFailover;
    }}
  />`;
}
