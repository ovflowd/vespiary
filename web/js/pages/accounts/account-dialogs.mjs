import { useState } from 'preact/hooks';

import { CopyButton } from '../../components/buttons.mjs';
import { DialogActions } from '../../components/dialog.mjs';
import { TextField } from '../../components/fields.mjs';
import { ErrorNotice, FormError, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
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

/**
 * The login command of a `cli_login` account, with a copy button.
 *
 * @param {{ account: any, data: { command: string, note?: string } }} props
 * - The account and GET /accounts/:id/login
 * @returns {Markup} The instructions
 */
const LoginInstructions = ({ account, data }) =>
  html`<p>
      Run this as the daemon's user on every node that should use
      ${account.label}:
    </p>
    <div class="secret-once">
      <code>${data.command}</code><${CopyButton} text=${data.command} />
    </div>
    ${data.note ? html`<p class="muted small">${data.note}</p>` : null}
    <p class="muted small">Then press Test to check the login.</p>`;

/**
 * How to sign a `cli_login` account in: its CLI keeps the login in a
 * per-account home on each node.
 *
 * @param {{ account: any, onClose: () => void }} props - The account and the
 * close handler
 * @returns {Markup} The instructions and a Done button
 */
export const LoginCommand = ({ account, onClose }) => {
  const login = useResource(
    signal =>
      api.get(`/accounts/${encodeURIComponent(account.id)}/login`, { signal }),
    [account.id]
  );
  /** @type {Markup} */
  let body = null;
  if (login.data) {
    body = html`<${LoginInstructions} account=${account} data=${login.data} />`;
  } else if (login.loading) {
    body = html`<${Loading} />`;
  }

  return html`<div class="stack">
    <${ErrorNotice} error=${login.error} retry=${login.reload} />
    ${body}
    <div class="actions">
      <button type="button" class="primary" onClick=${onClose}>Done</button>
    </div>
  </div>`;
};
