import { useState } from 'preact/hooks';

import {
  DialogActions,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { WeightField } from '../../components/forms/account-form.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { numberInput } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Replaces the stored API key or OAuth token of an account.
 *
 * @param {{ account: any, onDone: () => void, onCancel: () => void }} props
 * - The account, what to do after replacing, and the cancel handler
 * @returns {Markup} The form
 */
export const ReplaceSecret = ({ account, onDone, onCancel }) => {
  const [secret, setSecret] = useState('');
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** @param {SubmitEvent} event - The form's submit */
  const submit = async event => {
    event.preventDefault();

    try {
      await api.patch(`/accounts/${encodeURIComponent(account.id)}`, {
        secret,
      });
      toast('Credential replaced.', 'ok');
      onDone();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<form class="form" onSubmit=${submit}>
    <${TextField}
      label=${account.authKind === 'oauth_token' ? 'New OAuth token' : 'New API key'}
      type="password"
      value=${secret}
      onInput=${setSecret}
      required=${true}
      hint=${account.secret?.fingerprint && `The SHA-256 of the stored one starts with ${account.secret.fingerprint}.`}
      autocomplete="new-password"
      mono=${true}
    />
    <${FormError} message=${error} />
    <${DialogActions}
      onCancel=${onCancel}
      label="Replace"
      disabled=${!secret}
    />
  </form>`;
};

/**
 * Replaces an account's credential in a dialog.
 *
 * @param {{ account: any, onClose: () => void, onDone: () => void }} props
 * - The account, or nothing when closed, and what is called when the dialog
 * closes and once the credential is replaced
 * @returns {Markup} The dialog
 */
export const ReplaceSecretDialog = ({ account, onClose, onDone }) =>
  html`<${Modal}
    open=${Boolean(account)}
    title=${`Replace the credential of ${account?.label ?? ''}`}
    onClose=${onClose}
  >
    ${account ? html`<${ReplaceSecret} account=${account} onDone=${onDone} onCancel=${onClose} />` : null}
  <//>`;

/**
 * Saves the label, the weight or both as typed.
 *
 * @param {any} account - The account
 * @param {{ label?: string, weight?: string }} edited - What changes
 * @returns {Promise<any>} The changed account
 */
export const saveAccount = (account, { label, weight }) =>
  api.patch(`/accounts/${encodeURIComponent(account.id)}`, {
    label: label?.trim(),
    weight:
      weight === undefined ? undefined : numberInput(weight, account.weight),
  });

/**
 * Changes how much of the automatic runs an account gets.
 *
 * @param {{ account: any, onDone: () => void, onCancel: () => void }} props
 * - The account, what to do after saving, and the cancel handler
 * @returns {Markup} The form
 */
export const ChangeWeight = ({ account, onDone, onCancel }) => {
  const [weight, setWeight] = useState(String(account.weight));
  const form = useDialogSubmit(
    () => saveAccount(account, { weight }),
    saved => {
      toast(`Weight of ${account.label} set to ${saved.weight}.`, 'ok');
      onDone();
    }
  );

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${WeightField}
      value=${weight}
      onInput=${setWeight}
      required=${true}
      error=${form.errors.weight}
    />
    <${FormFooter}
      busy=${form.busy}
      label="Save"
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
