import { useState } from 'preact/hooks';

import { DialogActions } from '../../components/dialog.mjs';
import { TextField } from '../../components/fields.mjs';
import { FormError } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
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
