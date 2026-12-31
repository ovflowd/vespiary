import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import {
  CancelButton,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { Field } from '../../components/fields/field.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { bytes, shortDateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { kindOf } from './backups-table.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Backup } from './backups-table.mjs' */

/**
 * What a restore does, before anybody agrees to it.
 *
 * @returns {Markup} The list
 */
const Consequences = () =>
  html`<ul class="restore-effects small">
      <li>
        What was done since this backup is lost. The database as it is now is
        kept in the list of backups.
      </li>
      <li>
        Vespiary restarts. Everyone is signed out, all tokens end and other
        nodes have to join again.
      </li>
      <li>
        Waiting and unused approvals expire. Jobs, review loops, merge queues
        and the orchestrator's requests wait for you, and runner pools stop.
      </li>
      <li>
        Accounts and file servers stay as they are now. Those only the backup
        has come back without their password or token.
      </li>
      <li>
        Projects, MCP servers, node file rules, owners, passkeys and the
        settings for sign-in, safety and what may run stay as they are now.
        Other settings, such as models and time limits, are the backup's.
      </li>
      <li>
        What only the backup has comes back switched off. Restore only a backup
        that you made.
      </li>
    </ul>
    <p class="muted small">
      No job may run and no other node may use the database: drain first, on the
      <a href=${href('/nodes')}>Nodes</a> page.
    </p>`;

/**
 * @param {{ backup: Backup, typedKey: string, onStarted: () => void,
 * onClose: () => void }} props - The backup, its key when just typed, and
 * what follows
 * @returns {Markup} The confirmation form
 */
const RestoreForm = ({ backup, typedKey, onStarted, onClose }) => {
  const [key, setKey] = useState(typedKey);
  const form = useDialogSubmit(
    () =>
      api.post(
        `/backups/${encodeURIComponent(backup.id)}/restore`,
        backup.current ? {} : { key: key.trim() }
      ),
    onStarted
  );

  return html`<${SubmitForm} submission=${form}>
    <p>
      <strong>${shortDateTime(backup.at)}</strong><br />
      <span class="muted small"
        >${kindOf(backup.id)}, ${bytes(backup.size)}</span
      >
    </p>
    <${Consequences} />
    ${
      !backup.current &&
      html`<${TextField}
        label="The key it was made with"
        value=${key}
        onInput=${setKey}
        required
        mono
        maxLength=${200}
      />`
    }
    <${FormError} message=${form.error} />
    <${FormActions}>
      <${CancelButton} onCancel=${onClose}>Cancel<//>
      <${SubmitButton}
        busy=${form.busy}
        disabled=${!backup.current && !key.trim()}
        >Restore and restart<//
      >
    <//>
  <//>`;
};

/**
 * Confirms a restore, then says what happens while Vespiary restarts.
 *
 * @param {{ backup: Backup, typedKey?: string,
 * onClose: () => void }} props - What to restore, its key when it was just
 * typed, and what closes the dialog
 * @returns {Markup} The dialog
 */
export const RestoreDialog = ({ backup, typedKey = '', onClose }) => {
  const [started, setStarted] = useState(false);

  return html`<${Modal}
    open
    focusTitle
    title=${started ? 'Restarting to restore' : 'Restore this backup?'}
    onClose=${onClose}
  >
    ${
      started
        ? html`<p role="status">
              Vespiary is restarting with the backup. Sign in again with your
              passkey once it is back.
            </p>
            <p class="muted small">
              If you started Vespiary by hand, start it again within 5 minutes.
            </p>
            <div class="actions control-row">
              <button type="button" class="primary" onClick=${onClose}>
                Close
              </button>
            </div>`
        : html`<${RestoreForm}
            backup=${backup}
            typedKey=${typedKey}
            onStarted=${() => setStarted(true)}
            onClose=${onClose}
          />`
    }
  <//>`;
};

/**
 * @param {File | null} file - The chosen file
 * @param {string} key - Its key, or nothing for the key used here
 * @returns {Promise<any>} The kept backup
 */
const uploadBackup = async (file, key) => {
  // A header takes no such character, and the failed request would read as
  // Vespiary being unreachable.
  if (/[^\t\x20-\x7e]/.test(key)) {
    throw new Error('That is not a backup key: check what you pasted.');
  }

  const answer = await api.post(
    '/backups/upload',
    file,
    key ? { headers: { 'x-vespiary-backup-key': key } } : undefined
  );

  return answer;
};

/**
 * @param {{ onUploaded: (backup: Backup, key: string) => void,
 * onClose: () => void }} props - What gets the checked backup, and what closes
 * @returns {Markup} The file and key form
 */
const UploadForm = ({ onUploaded, onClose }) => {
  const [file, setFile] = useState(/** @type {File | null} */ (null));
  const [key, setKey] = useState('');
  const form = useDialogSubmit(
    () => uploadBackup(file, key.trim()),
    ({ backup }) => onUploaded(backup, key.trim())
  );

  return html`<${SubmitForm} submission=${form}>
    <p class="muted small">
      The file is checked completely before it is kept. Nothing is restored yet.
    </p>
    <${Field} label="Backup file (.vbak)">
      ${(/** @type {any} */ wiring) =>
        html`<input
          ...${wiring}
          type="file"
          accept=".vbak"
          onChange=${(/** @type {Event} */ event) => setFile(/** @type {HTMLInputElement} */ (event.currentTarget).files?.[0] ?? null)}
        />`}
    <//>
    <${TextField}
      label="Its key, if it is not the key used here"
      value=${key}
      onInput=${setKey}
      mono
      maxLength=${200}
    />
    <${FormError} message=${form.error} />
    <${FormActions}>
      <${CancelButton} onCancel=${onClose}>Cancel<//>
      <${SubmitButton} busy=${form.busy} disabled=${!file}>Upload<//>
    <//>
  <//>`;
};

/**
 * Takes a backup from a file, to restore it.
 *
 * @param {{ onUploaded: (backup: Backup, key: string) => void,
 * onClose: () => void }} props - What gets the checked backup, and what closes
 * @returns {Markup} The dialog
 */
export const UploadDialog = ({ onUploaded, onClose }) =>
  html`<${Modal} open title="Upload a backup" onClose=${onClose}>
    <${UploadForm} onUploaded=${onUploaded} onClose=${onClose} />
  <//>`;
