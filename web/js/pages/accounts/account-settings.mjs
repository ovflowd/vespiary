import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { LabelAndWeight } from '../../components/forms/account-form.mjs';
import { html } from '../../lib/html.mjs';
import {
  SettingsForm,
  useSettingsForm,
} from '../integrations/settings-form.mjs';
import {
  enableAccount,
  ReplaceSecretDialog,
  saveAccount,
} from './account-dialogs.mjs';
import { ReplaceKeyButton } from './account-row.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What the form shows of an account.
 *
 * @param {any} account - The account
 * @returns {{ label: string, weight: string }} The values
 */
const valuesOf = account => ({
  label: account.label,
  weight: String(account.weight),
});

/**
 * Changes a provider account's label and weight.
 *
 * @param {{ account: any, reload: () => Promise<void> }} props - An entry of
 * GET /accounts, and a reload
 * @returns {Markup} The form
 */
export const AccountSettings = ({ account, reload }) => {
  const { edits, form } = useSettingsForm({
    record: account,
    valuesOf,
    send: saveAccount,
    reload,
  });

  return html`<${SettingsForm} edits=${edits} form=${form}>
    <${LabelAndWeight}
      draft=${edits.values}
      set=${edits.set}
      errors=${form.errors}
    />
  <//>`;
};

/**
 * Replace key, with its dialog, and Disable or Enable, as the Agents section
 * offers them.
 *
 * @param {{ account: any, reload: () => Promise<void> }} props - The account,
 * and a reload
 * @returns {Markup} The buttons and the dialog
 */
export const AccountActions = ({ account, reload }) => {
  const [replacing, setReplacing] = useState(false);
  /** Enables or disables the account. */
  const toggle = async () => {
    await enableAccount(account.id, !account.enabled);
    await reload();
  };

  return html`<${ReplaceKeyButton}
      account=${account}
      onReplace=${() => setReplacing(true)}
    />
    <${ActionButton} class="small" onClick=${toggle}
      >${account.enabled ? 'Disable' : 'Enable'}<//
    >
    <${ReplaceSecretDialog}
      account=${replacing ? account : null}
      onClose=${() => setReplacing(false)}
      onDone=${() => {
        setReplacing(false);
        void reload();
      }}
    />`;
};
