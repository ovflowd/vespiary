import { useState } from 'preact/hooks';

import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useListActions, testCommand } from '../../lib/list-actions.mjs';
import { location, setQuery } from '../../lib/router.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { integrationPath } from '../integrations/sections.mjs';
import { useDropSettings } from '../integrations/settings-form.mjs';
import { AccountCard, canVerify } from './account-card.mjs';
import { AccountForm } from './account-form.mjs';
import { ConnectionForm } from './connection-form.mjs';
import { runAccountTest } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The toast tone of a check status. */
const TOAST_TONES = /** @type {Record<string, 'ok' | 'info' | 'danger'>} */ ({
  ok: 'ok',
  warn: 'info',
  fail: 'danger',
});

/**
 * Tests an account against its host.
 *
 * @param {any} account - The account
 * @returns {Promise<void>}
 */
export const testAccount = async account => {
  try {
    const check = await runAccountTest(account.id);
    toast(
      `${account.label}: ${check.detail}`,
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
 * @returns {Promise<boolean>} False when the user backed out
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

  return ok;
};

/**
 * Removes an account and what was typed into its settings.
 *
 * @param {any} account - The account
 * @param {{ dropSettings: (id: string) => void, reload: () => Promise<void> }} after
 * - Drops an account's unsaved settings, and reloads the accounts
 * @returns {Promise<void>}
 */
const removeAndReload = async (account, { dropSettings, reload }) => {
  const removed = await removeAccount(account);
  if (removed) {
    dropSettings(account.id);
    await reload();
  }
};

/**
 * Asks the host again what an account may do.
 *
 * @param {any} account - The account
 * @param {() => Promise<void>} reload - Reloads the accounts
 * @returns {Promise<void>}
 */
export const verifyGrants = async (account, reload) => {
  await requestGrants(account);
  await reload();
};

/**
 * Confirm a change to cancellation access for the existing connection.
 * @param {any} account - Managed GitHub connection
 * @param {()=>Promise<void>} reload - Account listing
 */
const toggleCiWrite = async (account, reload) => {
  const enabled = account.connection.selection.ci !== 'write';
  const label = enabled ? 'Allow CI write' : 'Disable CI write';
  const ok = await confirmAction({
    title: `${label} for “${account.label}”?`,
    body: enabled
      ? 'Vespiary can cancel queued runs for replaced commits where this App has Actions write access.'
      : 'Vespiary will stop cancelling queued runs with this connection. The existing credential stays in use.',
    confirmLabel: label,
  });
  if (ok) {
    await api.patch(
      `/git/accounts/${encodeURIComponent(account.id)}/permissions`,
      { enableCiWrite: enabled }
    );
    toast(enabled ? 'CI write enabled.' : 'CI write disabled.', 'ok');
    await reload();
  }
};

/**
 * Offer in-place cancellation controls for managed GitHub connections.
 * @param {any} account - Git account
 * @param {()=>Promise<void>} reload - Account listing
 * @returns {(() => Promise<void>) | undefined} Available account action
 */
const ciWriteAction = (account, reload) =>
  account.hostType === 'github' &&
  ((account.method === 'github-app' && account.connection?.auth === 'app') ||
    account.connection?.selection.ci === 'write')
    ? () => toggleCiWrite(account, reload)
    : undefined;

/**
 * The dialog that changes what an account with managed permissions may do.
 *
 * @param {{ account: any, onClose: () => void }} props - The account, or
 * nothing when closed, and what closes the dialog
 * @returns {Markup} The dialog
 */
export const EditPermissions = ({ account, onClose }) =>
  html`<${Modal}
    open=${Boolean(account)}
    title=${`Edit permissions for ${account?.label ?? ''}`}
    onClose=${onClose}
    wide=${true}
  >
    ${account ? html`<${ConnectionForm} key=${account.id} account=${account} onDone=${onClose} />` : null}
  <//>`;

/**
 * Git accounts: how Vespiary reaches each host.
 *
 * @param {{ data: any, loading: boolean, reload: () => Promise<void> }} props
 * - GET /git, whether it loads, and a reload
 * @returns {Markup} The panel
 */
export const AccountsPanel = ({ data, loading, reload }) => {
  const [dialog, setDialog] = useState(/** @type {string | null} */ (null));
  const accounts = /** @type {any[]} */ (data?.accounts ?? []);
  const bulk = useListActions(accounts, accountCommands, reload);
  const reauthorize = location.value.query.get('reauthorize');
  const editing = accounts.find(
    account => account.connection && account.id === (dialog ?? reauthorize)
  );
  /** Closes the dialog and reloads. */
  const close = () => {
    setDialog(null);
    setQuery({ reauthorize: null });
    void reload();
  };
  const dropSettings = useDropSettings();

  return html`<div class="stack">
    <${SectionHeader} description="How Vespiary signs in to each git host.">
      <button
        type="button"
        class="small primary"
        onClick=${() => setDialog('add')}
      >
        <${Icon} name="plus" />Add account
      </button>
    <//>
    <${Loaded}
      loading=${loading}
      skeleton=${html`<${SkeletonCard} grid="grid wide" label="Loading Git accounts" />`}
      empty=${accounts.length === 0}
      fallback=${html`<${Card}><${Empty} title="No git accounts yet">Without one, jobs use the daemon user's own git credentials. With a GitHub App, the daemon mints a short-lived token for the repository it accesses.<//><//>`}
    >
      ${bulk.bar}
      <div class="grid wide">
        ${accounts.map(
          account =>
            html`<${AccountCard}
              key=${account.id}
              account=${account}
              page=${integrationPath({ group: 'git', ref: account.id })}
              check=${bulk.check(account)}
              onTest=${testAccount}
              onRemove=${() => removeAndReload(account, { dropSettings, reload })}
              onVerify=${() => verifyGrants(account, reload)}
              onEdit=${() => setDialog(account.id)}
              onToggleCiWrite=${ciWriteAction(account, reload)}
            />`
        )}
      </div>
    <//>
    <${EditPermissions} account=${editing} onClose=${close} />
    <${Modal}
      open=${dialog === 'add' || dialog === 'advanced'}
      title="Add a git account"
      onClose=${close}
      wide=${true}
    >
      ${dialog === 'add' ? html`<${ConnectionForm} onDone=${close} onAdvanced=${() => setDialog('advanced')} />` : null}
      ${dialog === 'advanced' ? html`<${AccountForm} onDone=${close} />` : null}
    <//>
  </div>`;
};

/** @param {any} account - Git account
 * @returns {Promise<unknown>} Refresh the verified access */
function requestGrants(account) {
  return api.post(
    `/git/accounts/${encodeURIComponent(account.id)}/verify-grants`
  );
}

const accountCommands = [
  testCommand(runAccountTest),
  {
    label: 'Verify grants',
    icon: 'check',
    eligible: canVerify,
    apply: requestGrants,
  },
];
