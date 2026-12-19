import { api } from '../lib/api.mjs';
import { SECOND_MS } from '../lib/constants.mjs';
import { dateTime } from '../lib/format.mjs';
import { useTick } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { canSignIn } from '../lib/login.mjs';
import { toast } from '../lib/toast.mjs';
import { ActionButton } from './buttons.mjs';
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
 * Choose the status and the action to offer beside it.
 *
 * @param {any} account - An entry of GET /accounts
 * @returns {{ text: string, tone: Tone, action?: 'login' | 'test', detail?: string }} The status
 */
export const accountState = account => {
  if (!account.enabled) {
    return { text: 'disabled', tone: 'neutral' };
  }

  if (account.cooldownUntil > Date.now()) {
    return {
      text: 'cooldown',
      tone: 'warn',
      detail: `Resets ${dateTime(account.cooldownUntil)}`,
    };
  }

  const guided = canSignIn(account);
  if (account.lastError) {
    const when = account.lastErrorAt
      ? dateTime(account.lastErrorAt)
      : 'Time unknown';
    const recovery = recoveryFor(account.lastErrorClass, guided);
    return {
      text: 'failing',
      tone: 'danger',
      action: recovery.action,
      detail: `${when} — ${account.lastError}\n${recovery.fix}`,
    };
  }

  if (typeof account.lastVerifiedAt === 'number') {
    return { text: 'ok', tone: 'ok' };
  }

  return guided
    ? { text: 'needs sign-in', tone: 'warn', action: 'login' }
    : { text: 'enabled', tone: 'ok' };
};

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
    tooltip=${compact}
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
    ${!badgeOnly && state.action === 'login' ? html`<${SignInButton} account=${account} onLogin=${onLogin} />` : null}
    ${!badgeOnly && state.action === 'test' ? html`<${TestButton} account=${account} reload=${reload} />` : null}
  </div>`;
};
