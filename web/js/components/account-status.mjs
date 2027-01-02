import { useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { AUTH_KIND_LABELS, SECOND_MS } from '../lib/constants.mjs';
import { dateTime, providerLabel, sentenceCase } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { canSignIn } from '../lib/login.mjs';
import { useAccounts } from '../lib/resources.mjs';
import { status } from '../lib/status.mjs';
import { toast } from '../lib/toast.mjs';
import { useTick } from '../lib/use-poll.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { IconButton } from './buttons/icon-button.mjs';
import { CardAction } from './card-actions.mjs';
import { CheckField } from './fields/check-field.mjs';
import { SelectField } from './fields/select-field.mjs';
import { Icon } from './icons.mjs';
import { Badge } from './ui/badge.mjs';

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

/**
 * @param {any} account - A provider account or integration health summary
 * @returns {boolean} Whether the check passes for a provider account or integration health summary.
 */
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
    : { text: 'not tested', tone: 'neutral' };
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

/** How each state reads, in the words of an integration's card. */
const STATE_WORDS = /** @type {Record<string, string>} */ ({
  ok: 'Connected',
  failing: 'Error',
  cooldown: 'Limit reached',
});

/**
 * What an account signs in with, on the line under its name.
 *
 * @param {any} account - The account
 * @returns {string} The provider and the credential
 */
export const accountMethod = ({ provider, authKind }) =>
  [
    providerLabel(provider),
    authKind === 'cli_login'
      ? 'CLI sign-in'
      : (AUTH_KIND_LABELS[authKind] ?? authKind),
  ].join(' · ');

/**
 * A sign-in gets the labelled button only when something waits on it: the
 * account has no working sign-in, or the orchestrator is stopped for one.
 * Signing in again is otherwise one more icon action.
 *
 * @param {any} account - The account
 * @param {boolean} again - Whether it is already signed in
 * @returns {boolean} Whether to show the labelled button
 */
export const signInLeads = (account, again) => {
  const current = status.value;
  const session = current?.orchestrator;
  return (
    !again ||
    Boolean(
      session?.state === 'needs_login' &&
      session.nodeId === current?.node?.id &&
      session.accountId &&
      session.accountId === (account.ref ?? account.id)
    )
  );
};

/**
 * Open a guided sign-in for this account.
 *
 * @param {{ account: any, again?: boolean, iconOnly?: boolean, onLogin: (account: any) => void }} props - Account and dialog opener
 * @returns {Markup} The button
 */
export const SignInButton = ({ account, onLogin, again = false, iconOnly }) => {
  const primary = signInLeads(account, again);
  const label = primary ? 'Sign in' : 'Sign in again';
  const name = account.label ? `${label} to ${account.label}` : label;
  if (iconOnly) {
    return html`<${IconButton}
      label=${name}
      icon="login"
      bordered=${primary}
      class=${primary ? 'primary' : undefined}
      aria-haspopup="dialog"
      onClick=${() => onLogin(account)}
    />`;
  }

  return html`<button
    type="button"
    class=${primary ? 'small primary' : 'small'}
    onClick=${() => onLogin(account)}
    aria-label=${name}
  >
    <${Icon} name="login" />${label}
  </button>`;
};

/**
 * Check a credential and refresh its status.
 *
 * @param {{ account: any, reload: () => void, icon?:boolean }} props - Account and reload callback
 * @returns {Markup} The button
 */
export const TestButton = ({ account, reload, icon }) => {
  /** Report the provider response before refreshing the list. */
  const test = async () => {
    const result = await testCredential(account.id);
    toast(
      result.detail ??
        (result.ok ? 'The credential works.' : 'The test failed.'),
      result.ok ? 'ok' : 'danger'
    );
    reload();
  };
  if (icon) {
    return html`<${CardAction}
      label=${`Test ${account.label}`}
      icon="check"
      onClick=${test}
    />`;
  }
  return html`<${ActionButton}
    class="small"
    onClick=${test}
    label=${`Test ${account.label}`}
    >Test<//
  >`;
};

/**
 * Show the account's status, with a failure's details.
 *
 * @param {{ account: any }} props - An entry of GET /accounts
 * @returns {Markup} The badge
 */
export const AccountStatus = ({ account }) => {
  const state = useAccountState(account);
  const long = (state.detail?.length ?? 0) > 300;
  return html`<div class="row">
    <${Badge} tone=${state.tone} detail=${long ? undefined : state.detail}
      >${STATE_WORDS[state.text] ?? sentenceCase(state.text)}<//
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
  </div>`;
};
/**
 * @param {{target:any,onChange:(value:any)=>void,inherit?:boolean}} props - Same-provider selection
 * @returns {Markup} Markup for “Account”, or no content when hidden.
 */
export function AccountChoice({ target, onChange, inherit }) {
  const accounts = useAccounts();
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
/**
 * @param {{job:any,choice:any}} props - Run-again override
 * @returns {Markup} Markup for the account choice.
 */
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

/** @param {string} id - Account
 * @returns {Promise<any>} Provider response */
export const testCredential = id =>
  api.post(`/accounts/${encodeURIComponent(id)}/test`, {});
