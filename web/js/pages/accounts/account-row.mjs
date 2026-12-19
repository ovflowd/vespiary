import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import { Badge, Time } from '../../components/ui.mjs';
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
const CredentialButtons = ({ account, onReplace, onLogin }) =>
  html`${
    canSignIn(account)
      ? html`<button
          type="button"
          class="small"
          onClick=${() => onLogin(account)}
          aria-label=${`Sign in to ${account.label}`}
        >
          <${Icon} name="login" />Sign in
        </button>`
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

/**
 * Test, enable/disable, credential and remove buttons of an account.
 *
 * @param {AccountRowProps} props - The account, a reload, and the dialog
 * openers
 * @returns {Markup} The buttons
 */
const AccountControls = ({ account, reload, onReplace, onLogin }) => {
  const id = encodeURIComponent(account.id);
  /** Read the limits without running a turn. */
  const refresh = async () => {
    await api.post(`/accounts/${id}/refresh`, {});
    reload();
  };
  /** Tests the credential and reports the outcome. */
  const test = async () => {
    const result = await api.post(`/accounts/${id}/test`, {});
    toast(
      result.detail ??
        (result.ok ? 'The credential works.' : 'The test failed.'),
      result.ok ? 'ok' : 'danger'
    );
    reload();
  };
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
  return html`<${ActionButton}
      class="small icon"
      label="Refresh usage"
      title="Refresh usage"
      disabled=${!account.enabled || account.usageProbe?.supported === false}
      onClick=${refresh}
      ><${Icon} name="refresh"
    /><//>
    <${ActionButton}
      class="small"
      onClick=${test}
      label=${`Test ${account.label}`}
      >Test<//
    >
    <${ActionButton} class="small" onClick=${toggle}
      >${account.enabled ? 'Disable' : 'Enable'}<//
    >
    <${CredentialButtons}
      account=${account}
      onReplace=${onReplace}
      onLogin=${onLogin}
    />
    <${ActionButton}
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
export const AccountRow = ({ account, windows, reload, onReplace, onLogin }) =>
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
      ${account.enabled ? html`<${Badge} tone="ok">enabled<//>` : html`<${Badge}>disabled<//>`}
      ${account.usageProbe?.error ? html`<${Badge} tone="warn" detail=${account.usageProbe.error}>usage refresh failed<//>` : null}
    </td>
    <td class="num">${account.weight}</td>
    <td><${UsageWindows} probe=${account.usageProbe} windows=${windows} /></td>
    <td class="small">
      <${Time} at=${account.lastUsedAt} />
      ${account.lastError ? html` <${Badge} tone="danger" detail=${account.lastError}>last error<//>` : null}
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
