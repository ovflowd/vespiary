import {
  useAccountState,
  AccountStatus,
  TestButton,
} from '../../components/account-status.mjs';
import { AccountWeight } from '../../components/account-weight.mjs';
import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { Time } from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { canSignIn } from '../../lib/login.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} AccountRowProps
 * @property {any} account - An entry of GET /accounts
 * @property {any[]} [accounts] - Provider accounts across all pages
 * @property {any[]} [windows] - Its usage windows from GET /usage/limits
 * @property {() => void} reload - Reloads the accounts
 * @property {(account: any) => void} onReplace - Opens the replace-credential
 * dialog
 * @property {(account: any) => void} onLogin - Opens the sign-in dialog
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
    body: 'This deletes its stored credential. Running jobs keep their environment.',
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
 * "Sign in" for an account the node can sign in, "Replace key" for one with
 * a stored credential; a Claude OAuth token account has both.
 *
 * @param {Omit<AccountRowProps, 'reload'>} props - The account and the dialog
 * openers
 * @returns {Markup} The buttons
 */
const CredentialButtons = ({ account, onReplace, onLogin }) => {
  const state = useAccountState(account);
  const signIn = state.action === 'login';
  return html`${
    (signIn || state.text === 'ok') && canSignIn(account)
      ? html`<${Tooltip} content=${signIn ? null : 'Sign in again'}
          ><button
            type="button"
            class=${signIn ? 'small' : 'small icon'}
            onClick=${() => onLogin(account)}
            aria-label=${signIn ? `Sign in as ${account.label}` : `Sign in again as ${account.label}`}
          >
            <${Icon}
              name=${signIn ? 'login' : 'refresh'}
            />${signIn ? 'Sign in' : null}
          </button><//
        >`
      : null
  }
  ${
    account.authKind === 'cli_login'
      ? null
      : html`<button
          type="button"
          class="small"
          onClick=${() => onReplace(account)}
        >
          <${Icon} name="key" />Replace key
        </button>`
  }`;
};

/**
 * Test, enable/disable, credential and remove buttons of an account.
 *
 * @param {AccountRowProps} props - The account, a reload, and the dialog
 * openers
 * @returns {Markup} The buttons
 */
const AccountControls = ({ account, reload, onReplace, onLogin }) => {
  const id = encodeURIComponent(account.id);
  /** Enables or disables the account. */
  const toggle = async () => {
    await api.patch(`/accounts/${id}`, { enabled: !account.enabled });
    reload();
  };
  /** Removes the account, unless the user backs out. */
  const remove = async () => {
    const removed = await removeAccount(account);
    if (removed) {
      reload();
    }
  };
  return html`<${TestButton} account=${account} reload=${reload} compact />
    <${ActionButton}
      tooltip
      class="small icon"
      onClick=${toggle}
      label=${`${account.enabled ? 'Disable' : 'Enable'} ${account.label}`}
      ><${Icon} name=${account.enabled ? 'pause' : 'play'}
    /><//>
    <${CredentialButtons}
      account=${account}
      onReplace=${onReplace}
      onLogin=${onLogin}
    />
    <${ActionButton}
      tooltip
      class="small icon danger"
      onClick=${remove}
      label=${`Remove ${account.label}`}
      ><${Icon} name="trash"
    /><//>`;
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
  accounts = [account],
  windows,
  reload,
  onReplace,
  onLogin,
}) =>
  html`<tr>
    <th scope="row">
      ${account.label}
      <div class="muted small">${account.id}</div>
    </th>
    <td>
      ${providerLabel(account.provider)}<${LoginTool} id=${account.provider} />
    </td>
    <td class="small">
      ${AUTH_KIND_LABELS[account.authKind] ?? account.authKind}
      ${account.secret?.set ? html`<div class="muted mono" title="SHA-256 prefix of the stored value">${account.secret.fingerprint}</div>` : null}
    </td>
    <td>
      <${AccountStatus}
        account=${account}
        reload=${reload}
        onLogin=${onLogin}
        badgeOnly
      />
    </td>
    <td>
      <${AccountWeight}
        account=${account}
        accounts=${accounts}
        reload=${reload}
      />
    </td>
    <td><${UsageWindows} windows=${windows} compact=${true} /></td>
    <td class="small">
      <${Time} at=${account.lastUsedAt} />
    </td>
    <${ActionsCell}>
      <${AccountControls}
        account=${account}
        reload=${reload}
        onReplace=${onReplace}
        onLogin=${onLogin}
      />
    <//>
  </tr>`;
