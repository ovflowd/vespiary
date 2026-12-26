import { useState } from 'preact/hooks';

import { DialogActions, useDialogSubmit } from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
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
 * Changes how much of the automatic runs an account gets.
 *
 * @param {{ account: any, onDone: () => void, onCancel: () => void }} props
 * - The account, what to do after saving, and the cancel handler
 * @returns {Markup} The form
 */
export const ChangeWeight = ({ account, onDone, onCancel }) => {
  const [weight, setWeight] = useState(String(account.weight));
  const form = useDialogSubmit(
    () =>
      api.patch(`/accounts/${encodeURIComponent(account.id)}`, {
        weight: numberInput(weight, account.weight),
      }),
    saved => {
      toast(`Weight of ${account.label} set to ${saved.weight}.`, 'ok');
      onDone();
    }
  );

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Weight"
      type="number"
      min=${0}
      max=${1000}
      value=${weight}
      onInput=${setWeight}
      required=${true}
      hint="Automatic runs are divided by weight and by the usage each account has left. Use 0 for pinned runs only."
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
