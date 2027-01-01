import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import {
  CancelButton,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { bytes, shortDateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { KeepQuestion, restoreOrAsk } from './backup-keep.mjs';
import { kindOf } from './backups-table.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Offer } from './backup-keep.mjs' */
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
 * @param {{ backup: Backup, secretKey: string,
 * onKey: (key: string) => void }} props - The backup, and its key as typed
 * @returns {Markup} Which backup it is and what restoring it does
 */
const Review = ({ backup, secretKey, onKey }) =>
  html`<p>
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
        value=${secretKey}
        onInput=${onKey}
        required
        mono
        maxLength=${200}
      />`
    }`;

/**
 * The answers to one restore: whether its credentials stay, and why the server
 * asks again.
 *
 * @param {{ backup: Backup, secretKey: string, offer: Offer | null,
 * onOffer: (offer: Offer | null) => void, onStarted: () => void }} asked - The
 * backup, its key, the list being looked at and what follows
 * @returns {{ form: ReturnType<typeof useDialogSubmit>, keep: boolean,
 * setKeep: (keep: boolean) => void, refused: string | null }} The form's state
 */
const useRestore = ({ backup, secretKey, offer, onOffer, onStarted }) => {
  const [keep, setKeep] = useState(false);
  const [refused, setRefused] = useState(/** @type {string | null} */ (null));
  const form = useDialogSubmit(
    () =>
      restoreOrAsk({
        id: backup.id,
        secret: backup.current ? {} : { key: secretKey.trim() },
        offer,
        keep,
      }),
    next => {
      if (!next) {
        onStarted();
        return;
      }

      // Another list is another question: its answer starts at no.
      setKeep(false);
      setRefused(next.refused ?? null);
      onOffer(next.offer);
    }
  );

  return { form, keep, setKeep, refused };
};

/**
 * The second click of a double click would answer the question that the first
 * one brought, before anybody has read it.
 *
 * @param {MouseEvent} event - A click on the submit button
 * @returns {void}
 */
const onlyOnce = event => {
  if (event.detail > 1) {
    event.preventDefault();
  }
};

/**
 * @param {{ backup: Backup, typedKey: string, offer: Offer | null,
 * onOffer: (offer: Offer | null) => void, onStarted: () => void,
 * onClose: () => void }} props - The backup, its key when just typed, the
 * credentials being asked about and what follows
 * @returns {Markup} The confirmation form
 */
const RestoreForm = props => {
  const { backup, offer, onClose } = props;
  const [key, setKey] = useState(props.typedKey);
  const { form, keep, setKeep, refused } = useRestore({
    ...props,
    secretKey: key,
  });
  const answer = keep ? 'Keep them and restore' : 'Restore without them';

  return html`<${SubmitForm} submission=${form}>
    ${
      offer
        ? html`<${KeepQuestion}
            offer=${offer}
            keep=${keep}
            onKeep=${setKeep}
          />`
        : html`<${Review} backup=${backup} secretKey=${key} onKey=${setKey} />`
    }
    <${FormError} message=${form.error ?? refused} />
    <${FormActions}>
      <${CancelButton} onCancel=${onClose}>Cancel<//>
      <${SubmitButton}
        busy=${form.busy}
        disabled=${!backup.current && !key.trim()}
        onClick=${onlyOnce}
        >${offer ? answer : 'Restore and restart'}<//
      >
    <//>
  <//>`;
};

/**
 * @param {{ onClose: () => void }} props - What closes the dialog
 * @returns {Markup} What happens while Vespiary restarts
 */
const Restarting = ({ onClose }) =>
  html`<p role="status">
      Vespiary is restarting with the backup. Sign in again with your passkey
      once it is back.
    </p>
    <p class="muted small">
      If you started Vespiary by hand, start it again within 5 minutes.
    </p>
    <div class="actions control-row">
      <button type="button" class="primary" onClick=${onClose}>Close</button>
    </div>`;

/**
 * Confirms a restore, asks about its credentials where they can stay, then says
 * what happens while Vespiary restarts.
 *
 * @param {{ backup: Backup, typedKey?: string,
 * onClose: () => void }} props - What to restore, its key when it was just
 * typed, and what closes the dialog
 * @returns {Markup} The dialog
 */
export const RestoreDialog = ({ backup, typedKey = '', onClose }) => {
  const [started, setStarted] = useState(false);
  const [offer, setOffer] = useState(/** @type {Offer | null} */ (null));
  const question = offer ? 'Keep these credentials?' : 'Restore this backup?';

  return html`<${Modal}
    open
    focusTitle
    title=${started ? 'Restarting to restore' : question}
    onClose=${onClose}
  >
    ${
      started
        ? html`<${Restarting} onClose=${onClose} />`
        : html`<${RestoreForm}
            backup=${backup}
            typedKey=${typedKey}
            offer=${offer}
            onOffer=${setOffer}
            onStarted=${() => setStarted(true)}
            onClose=${onClose}
          />`
    }
  <//>`;
};
