import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { Badge, Time } from '../../components/ui.mjs';
import { UsageWindows } from '../../components/usage-windows.mjs';
import { api } from '../../lib/api.mjs';
import { AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} AccountRowProps
 * @property {any} account - An entry of GET /accounts
 * @property {any[]} [windows] - Its usage windows from GET /usage/limits
 * @property {() => void} reload - Reloads the accounts
 * @property {(account: any) => void} onReplace - Opens the replace-credential
 * dialog
 * @property {(account: any) => void} onLogin - Opens the login-command dialog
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
    body: 'Its stored credential is deleted. Jobs already running keep their environment.',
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
 * Test, enable/disable, credential and remove buttons of an account.
 *
 * @param {AccountRowProps} props - The account, a reload, and the dialog
 * openers
 * @returns {Markup} The buttons
 */
const AccountControls = ({ account, reload, onReplace, onLogin }) => {
  const id = encodeURIComponent(account.id);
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
  const cliLogin = account.authKind === 'cli_login';

  return html`<${ActionButton}
      class="small"
      onClick=${test}
      label=${`Test ${account.label}`}
      >Test<//
    >
    <${ActionButton} class="small" onClick=${toggle}
      >${account.enabled ? 'Disable' : 'Enable'}<//
    >
    <button
      type="button"
      class="small"
      onClick=${() => (cliLogin ? onLogin(account) : onReplace(account))}
    >
      ${cliLogin ? 'Login command' : 'Replace key'}
    </button>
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
    <td>${providerLabel(account.provider)}</td>
    <td class="small">
      ${AUTH_KIND_LABELS[account.authKind] ?? account.authKind}
      ${account.secret?.set ? html`<div class="muted mono" title="SHA-256 prefix of the stored value">${account.secret.fingerprint}</div>` : null}
    </td>
    <td>
      ${account.enabled ? html`<${Badge} tone="ok">enabled<//>` : html`<${Badge}>disabled<//>`}
    </td>
    <td class="num">${account.weight}</td>
    <td><${UsageWindows} windows=${windows} /></td>
    <td class="small">
      <${Time} at=${account.lastUsedAt} />
      ${account.lastError ? html`<div class="error" title=${account.lastError}>${account.lastError}</div>` : null}
    </td>
    <td class="actions-cell">
      <div class="row-actions">
        <${AccountControls}
          account=${account}
          reload=${reload}
          onReplace=${onReplace}
          onLogin=${onLogin}
        />
      </div>
    </td>
  </tr>`;
