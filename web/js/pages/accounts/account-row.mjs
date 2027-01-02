import {
  accountMethod,
  needsSignIn,
  useAccountState,
  AccountStatus,
  SignInButton,
  signInLeads,
  TestButton,
} from '../../components/account-status.mjs';
import { providerActions } from '../../components/agent-default.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CardAction, CardActions } from '../../components/card-actions.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { ActionsCell, RowAction } from '../../components/row-actions.mjs';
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
import { AccountToggle } from './account-dialogs.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} AccountRowProps
 * @property {boolean} [active] - Selection mode
 * @property {Markup} [check] - Selection control
 * @property {any} account - An entry of GET /accounts
 * @property {(() => Promise<boolean>) | null} [onReview] - Accept outstanding terms, or null until terms are known
 * @property {any[]} [windows] - Its usage windows from GET /usage/limits
 * @property {() => void} reload - Reloads the accounts
 * @property {(account: any) => void} onReplace - Opens the replace-credential
 * dialog
 * @property {(account: any) => void} onLogin - Opens the sign-in dialog
 * @property {(account: any) => void} onSettings - Opens the account settings dialog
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
 * @param {AccountRowProps} props - Account and dialog openers
 * @returns {Markup} Guided sign-in, then account and provider controls with removal last
 */
const AccountControls = ({
  account,
  onReview,
  reload,
  onReplace,
  onLogin,
  onSettings,
}) => {
  const dropSettings = useDropSettings();
  const state = useAccountState(account);
  /** Removes the account, unless the user backs out. */
  const remove = async () => {
    const removed = await removeAccount(account);
    if (removed) {
      dropSettings(account.id);
      reload();
    }
  };
  const signs = isAdmin() && canSignIn(account) && onReview !== null;
  const again = !needsSignIn(account, state);
  const renews = signs && !onReview && !signInLeads(account, again);
  const login = onReview
    ? html`<${RowAction}
        opensDialog
        icon="approvals"
        label=${`Review terms for ${account.label}`}
        title="Review terms"
        onClick=${onReview}
      />`
    : html`<${SignInButton}
        iconOnly
        account=${account}
        again=${again}
        onLogin=${onLogin}
      />`;
  return html`<${CardActions}
    leading=${signs && !renews && login}
    remove=${html`<${ActionButton}
      class="small icon danger"
      label=${`Remove ${account.label}`}
      opensDialog
      onClick=${remove}
      ><${Icon} name="trash"
    /><//>`}
  >
    ${renews && html`<${CardAction} label=${`Sign in again to ${account.label}`} icon="login" opensDialog onClick=${() => onLogin(account)} />`}
    ${
      isAdmin() &&
      html`${providerActions({ provider: account.provider, reload })}
        <${CardAction}
          label=${`Account settings for ${account.label}`}
          icon="settings"
          opensDialog
          onClick=${() => onSettings(account)}
        />
        <${AccountToggle} ...${account} reload=${reload} />`
    }
    ${account.authKind !== 'cli_login' && html`<${CardAction} label=${`Replace key for ${account.label}`} icon="key" opensDialog onClick=${() => onReplace(account)} />`}
    <${TestButton} account=${account} reload=${reload} icon />
  <//>`;
};

/**
 * An account's weight, which admins can change, and its part of the next
 * automatic runs.
 *
 * @param {Pick<AccountRowProps, 'account' | 'onSettings'>} props - The account and
 * the dialog opener
 * @returns {Markup} The weight and the share it gives now
 */
const Weight = ({ account, onSettings }) => {
  const { label, weight, share } = account;
  const part = weight === 0 ? 'pinned only' : `${Math.round(share)}% of runs`;

  return html`<div class="account-weight">
    ${
      isAdmin()
        ? html`<button
            type="button"
            class="small"
            onClick=${() => onSettings(account)}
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
  active,
  check,
  windows,
  reload,
  onReplace,
  onLogin,
  onSettings,
}) =>
  html`<tr class="agent-account">
    ${active && html`<td class="select-cell">${check}</td>`}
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
      <${Weight} account=${account} onSettings=${onSettings} />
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
        onSettings=${onSettings}
        onReplace=${onReplace}
        onLogin=${onLogin}
      />
    <//>
  </tr>`;
