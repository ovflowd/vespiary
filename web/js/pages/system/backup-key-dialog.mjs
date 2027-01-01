import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CopyButton } from '../../components/buttons/copy-button.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { BackupStatus } from './backup-notices.mjs' */

/**
 * The key itself, whole: somebody may have to write it down.
 *
 * @param {{ value: string }} props - The key
 * @returns {Markup} It, with a copy button
 */
const Key = ({ value }) =>
  html`<div class="secret-once backup-key">
      <code>${value}</code
      ><${CopyButton} text=${value} name="Copy the backup key" />
    </div>
    <p class="small">
      Without this key your backups are lost. Save it somewhere else than the
      backups, such as in a password manager.
    </p>`;

/**
 * Makes another key after a confirmation.
 *
 * @returns {Promise<boolean>} False when the person backed out
 */
const changeKey = async () => {
  const ok = await confirmAction({
    title: 'Change the backup key?',
    body: 'Backups made until now open only with the old key: keep it as long as you keep them.',
    confirmLabel: 'Change key',
    danger: true,
  });

  if (ok) {
    await api.post('/backups/key/change');
    toast('The backup key is changed. Save the new one.', 'ok');
  }

  return ok;
};

/**
 * Shows the backup key to save it, or makes a new one.
 *
 * @param {{ info: NonNullable<BackupStatus['key']>, onClose: () => void,
 * onChanged: () => Promise<void> }} props - What the status says of the key,
 * what closes the dialog and what reloads the page's data
 * @returns {Markup} The dialog
 */
export const KeyDialog = ({ info, onClose, onChanged }) => {
  const [key, setKey] = useState(/** @type {string | null} */ (null));

  /** Reads the key, which the server notes as saved. */
  const show = async () => {
    const shown = await api.post('/backups/key/show');
    setKey(shown.key);
    await onChanged();
  };
  /** The new key is shown at once: it has to be saved. */
  const change = async () => {
    const changed = await changeKey();

    if (changed) {
      setKey(null);
      await onChanged();
      await show();
    }
  };

  return html`<${Modal} open title="Backup key" onClose=${onClose}>
    <p class="muted small">
      Every backup is locked with this key. This one was made${' '}
      <${Time} at=${info.createdAt} />.
    </p>
    ${key && html`<${Key} value=${key} />`}
    <div class="actions control-row">
      <${ActionButton} class="danger" opensDialog onClick=${change}
        >Change key<//
      >
      ${
        key
          ? html`<button type="button" class="primary" onClick=${onClose}>
              Done
            </button>`
          : html`<${ActionButton} class="primary" onClick=${show}
              ><${Icon} name="eye" />Show key<//
            >`
      }
    </div>
  <//>`;
};
