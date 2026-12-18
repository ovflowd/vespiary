import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  CliHint,
  DataTable,
  Empty,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { AccountForm } from './account-form.mjs';
import { DeviceSignIn } from './device-sign-in.mjs';
import { CheckBadge } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The toast tone of a check status. */
const TOAST_TONES = /** @type {Record<string, 'ok' | 'info' | 'danger'>} */ ({
  ok: 'ok',
  warn: 'info',
  fail: 'danger',
});

const METHODS = /** @type {Record<string, string>} */ ({
  'github-app': 'GitHub App',
  token: 'token',
  oauth: 'device sign-in',
  ssh: 'SSH key',
  cli: 'CLI sign-in',
});

/**
 * Tests an account against its host.
 *
 * @param {any} account - The account
 * @returns {Promise<void>}
 */
const testAccount = async account => {
  try {
    const check = await api.post(
      `/git/accounts/${encodeURIComponent(account.id)}/test`
    );
    toast(
      `${account.label}: ${check.status}: ${check.detail}`,
      TOAST_TONES[check.status] ?? 'info'
    );
  } catch (error) {
    toastError(error);
  }
};

/**
 * Removes an account after a confirmation.
 *
 * @param {any} account - The account
 * @returns {Promise<void>}
 */
const removeAccount = async account => {
  const ok = await confirmAction({
    title: `Remove the git account “${account.label}”?`,
    body: 'This deletes its token or key. Move any projects that use it to another account first.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (ok) {
    await api.del(`/git/accounts/${encodeURIComponent(account.id)}`);
    toast('Account removed.', 'ok');
  }
};

/**
 * One account row.
 *
 * @param {{ account: any }} props - The account
 * @returns {Markup} The row
 */
const AccountRow = ({ account }) =>
  html`<tr>
    <th scope="row">
      ${account.label}
      ${account.isDefault ? html` <${Badge} plain=${true}>default<//>` : null}
    </th>
    <td>
      ${account.host}
      <div class="muted small">${account.hostType}</div>
    </td>
    <td>${METHODS[account.method] ?? account.method}</td>
    <td><${CheckBadge} check=${account.lastCheck} /></td>
    <td>
      ${account.expiresAt ? html`<${Time} at=${account.expiresAt} />` : 'never'}
    </td>
    <${ActionsCell}>
      <${ActionButton} class="small" onClick=${() => testAccount(account)}
        >Test<//
      >
      <${ActionButton}
        class="small danger"
        onClick=${() => removeAccount(account)}
        ><${Icon} name="trash" />Remove<//
      >
    <//>
  </tr>`;

/**
 * Git accounts: how Vespiary reaches each host.
 *
 * @param {{ data: any, loading: boolean, reload: () => Promise<void> }} props
 * - GET /git, whether it loads, and a reload
 * @returns {Markup} The panel
 */
export const AccountsPanel = ({ data, loading, reload }) => {
  const [dialog, setDialog] = useState(/** @type {string | null} */ (null));
  /** @type {any[]} */
  const accounts = data?.accounts ?? [];
  /** Closes the dialog and reloads. */
  const close = () => {
    setDialog(null);
    void reload();
  };

  return html`<div class="stack">
    <div class="row end">
      <button type="button" onClick=${() => setDialog('device')}>
        <${Icon} name="key" />Sign in with a code
      </button>
      <button type="button" class="primary" onClick=${() => setDialog('add')}>
        <${Icon} name="plus" />Add account
      </button>
    </div>
    <${Loaded}
      loading=${loading}
      empty=${accounts.length === 0}
      fallback=${html`<${Card}><${Empty} title="No git accounts yet">Without one, jobs use the daemon user's own git credentials. With a GitHub App, each job gets a one-hour token for its repository only.<//><//>`}
    >
      <${DataTable}
        card=${true}
        caption="Git accounts"
        columns=${['Account', 'Host', 'Method', 'Last test', 'Expires', ACTIONS_COLUMN]}
      >
        ${accounts.map(account => html`<${AccountRow} account=${account} />`)}
      <//>
    <//>
    <${CliHint}
      cli="vespiary git accounts add work --host github.com --from-gh"
    />
    <${Modal}
      open=${dialog === 'add'}
      title="Add a git account"
      onClose=${close}
      wide=${true}
    >
      ${dialog === 'add' ? html`<${AccountForm} onDone=${close} />` : null}
    <//>
    <${Modal}
      open=${dialog === 'device'}
      title="Sign in with a device code"
      onClose=${close}
    >
      ${dialog === 'device' ? html`<${DeviceSignIn} onDone=${close} />` : null}
    <//>
  </div>`;
};
