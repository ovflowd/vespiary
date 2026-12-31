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
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Backup } from './backups-table.mjs' */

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
