import {
  accountMethod,
  needsSignIn,
  useAccountState,
  AccountStatus,
  SignInButton,
  TestButton,
} from '../../components/account-status.mjs';
import { ActionMenu } from '../../components/action-menu.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { KEPT_CREDENTIAL } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { integrationPath } from '../integrations/sections.mjs';
import { useDropSettings } from '../integrations/settings-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} AccountRowProps
 * @property {any} account - An entry of GET /accounts
 * @property {(() => Promise<boolean>) | null} [onReview] - Accept outstanding terms, or null until terms are known
 * @property {any[]} [windows] - Its usage windows from GET /usage/limits
 * @property {() => void} reload - Reloads the accounts
 * @property {(account: any) => void} onReplace - Opens the replace-credential
 * dialog
 * @property {(account: any) => void} onLogin - Opens the sign-in dialog
 * @property {(account: any) => void} onWeight - Opens the weight dialog
 */

/**
 * Removes an account after a confirmation.
 *
 * @param {any} account - The account
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeAccount = async account => {
  const ok = await confirmAction({
    title: `Remove ${account.label}?`,
    body: html`<${InlineCode}
      text=${`This deletes its stored credential${account.secret?.set ? `, ${KEPT_CREDENTIAL}` : '.'} Running jobs keep their environment.`}
    />`,
    confirmLabel: 'Remove account',
    danger: true,
  });
  if (ok) {
    await api.del(`/accounts/${encodeURIComponent(account.id)}`);
    toast('Account removed.', 'ok');
  }

  return ok;
};

/**
 * Enables or disables an account.
 *
 * @param {string} id - The account
 * @param {boolean} enabled - Whether jobs may use it
 * @returns {Promise<void>}
 */
export const enableAccount = async (id, enabled) => {
  await api.patch(`/accounts/${encodeURIComponent(id)}`, { enabled });
};

/**
 * "Replace key" for an account with a stored credential.
 *
 * @param {{ account: any, onReplace: (account: any) => void }} props - The
 * account and what opens the dialog
 * @returns {Markup} The button, or nothing for a sign-in on the node
 */
export const ReplaceKeyButton = ({ account, onReplace }) =>
  account.authKind === 'cli_login'
    ? null
    : html`<button
        type="button"
        class="small"
        onClick=${() => onReplace(account)}
      >
        <${Icon} name="key" />Replace key
      </button>`;

/**
 * Keep guided sign-in and testing visible alongside the management menu.
 *
 * @param {Omit<AccountRowProps, 'onWeight'>} props - The account, a reload, and
 * the dialog openers
 * @returns {Markup} The buttons
 */
const AccountControls = ({ account, onReview, reload, onReplace, onLogin }) => {
  const dropSettings = useDropSettings();
  const state = useAccountState(account);

  /** Enables or disables the account. */
  const toggle = async () => {
    await enableAccount(account.id, !account.enabled);
    reload();
  };
  /** Removes the account, unless the user backs out. */
  const remove = async () => {
    const removed = await removeAccount(account);
    if (removed) {
      dropSettings(account.id);
      reload();
    }
  };
  const login = onReview
    ? html`<${ActionButton}
        opensDialog=${true}
        class="small"
        onClick=${onReview}
        >Review terms<//
      >`
    : html`<${SignInButton}
        account=${account}
        again=${!needsSignIn(account, state)}
        onLogin=${onLogin}
      />`;
  return html`${isAdmin() && canSignIn(account) && onReview !== null && login}
    <${TestButton} account=${account} reload=${reload} />
    <${ActionMenu} label=${`More actions for ${account.label}`}>
      ${
        account.authKind === 'cli_login'
          ? null
          : html`<button
              type="button"
              class="small ghost"
              onClick=${() => onReplace(account)}
            >
              <${Icon} name="key" />Replace key
            </button>`
      }
      <${ActionButton} class="small ghost" onClick=${toggle}
        ><${Icon}
          name=${account.enabled ? 'pause' : 'play'}
        />${account.enabled ? 'Disable' : 'Enable'}<//
      >
      <${ActionButton} class="small ghost danger" onClick=${remove}
        ><${Icon} name="trash" />Remove<//
      >
    <//>`;
};

/**
 * An account's weight, which admins can change, and its part of the next
 * automatic runs.
 *
 * @param {Pick<AccountRowProps, 'account' | 'onWeight'>} props - The account and
 * the dialog opener
 * @returns {Markup} The weight and the share it gives now
 */
const Weight = ({ account, onWeight }) => {
  const { label, weight, share } = account;
  const part = weight === 0 ? 'pinned only' : `${Math.round(share)}% of runs`;

  return html`<div class="account-weight">
    ${
      isAdmin()
        ? html`<button
            type="button"
            class="small"
            onClick=${() => onWeight(account)}
            aria-label=${`Weight of ${label}: ${weight}`}
          >
            ${weight}
          </button>`
        : weight
    }
    <span class="muted small">${part}</span>
  </div>`;
};

/**
 * One account in the accounts table.
 *
 * @param {AccountRowProps} props - The account, a reload, and the dialog
 * openers
 * @returns {Markup} The table row
 */
export const AccountRow = ({
  account,
  onReview,
  windows,
  reload,
  onReplace,
  onLogin,
  onWeight,
}) =>
  html`<tr class="agent-account">
    <th scope="row">
      <a href=${href(integrationPath({ group: 'agent', ref: account.id }))}
        >${account.label}</a
      >
      <div class="muted small">${accountMethod(account)}</div>
      <${LoginTool} id=${account.provider} />
    </th>
    <td class="row-state">
      <${AccountStatus} account=${account} />
    </td>
    <td data-label="Weight">
      <${Weight} account=${account} onWeight=${onWeight} />
    </td>
    <td data-label="Usage limits">
      <${UsageWindows}
        windows=${account.enabled === false ? undefined : windows}
        compact=${true}
      />
    </td>
    <td class="small nowrap wide-only" data-label="Last used">
      <${Time} at=${account.lastUsedAt} />
    </td>
    <${ActionsCell}>
      <${AccountControls}
        account=${account}
        onReview=${onReview}
        reload=${reload}
        onReplace=${onReplace}
        onLogin=${onLogin}
      />
    <//>
  </tr>`;
