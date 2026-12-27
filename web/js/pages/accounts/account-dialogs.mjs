import { useState } from 'preact/hooks';

import { CardAction } from '../../components/card-actions.mjs';
import {
  DialogActions,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { numberInput } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';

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
 * Changes the account label and its share of automatic runs.
 *
 * @param {{ account: any, onDone: () => void, onCancel: () => void }} props
 * - The account, what to do after saving, and the cancel handler
 * @returns {Markup} The form
 */
export const AccountSettings = ({ account, onDone, onCancel }) => {
  const [label, setLabel] = useState(String(account.label));
  const [weight, setWeight] = useState(String(account.weight));
  const form = useDialogSubmit(
    () =>
      api.patch(`/accounts/${encodeURIComponent(account.id)}`, {
        ...(label.trim() !== account.label && { label: label.trim() }),
        weight: numberInput(weight, account.weight),
      }),
    saved => {
      toast(`Saved settings for ${saved.label}.`, 'ok');
      onDone();
    }
  );

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Label"
      value=${label}
      onInput=${setLabel}
      required
      error=${form.errors.label}
    />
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

/**
 * Integration summaries omit weight. Load the account only when editing.
 * @param {{item:any,close:()=>void,reload:()=>void}} props - Integration and callbacks
 * @returns {Markup} The selected account's settings
 */
export const AccountSettingsDialog = ({ item, close, reload }) => {
  const account = useResource(
    signal => api.get(`/accounts/${encodeURIComponent(item.ref)}`, { signal }),
    [item.ref]
  );
  return html`<${Modal}
    open
    title=${`Account settings for ${item.name}`}
    onClose=${close}
  >
    <${ErrorNotice} error=${account.error} retry=${account.reload} />
    ${account.loading && html`<${SkeletonCard} shape="form" label="Loading account settings" />`}
    ${
      account.data &&
      html`<${AccountSettings}
        account=${account.data}
        onCancel=${close}
        onDone=${() => {
          close();
          reload();
        }}
      />`
    }
  <//>`;
};

/**
 * @param {{id:string,label:string,enabled:boolean,reload:()=>void,denied?:string|null}} props - Account switch
 * @returns {Markup} The action opposite to the current state
 */
export const AccountToggle = ({ id, label, enabled, reload, denied }) => {
  /** Change only this account. */
  const toggle = async () => {
    await api.patch(`/accounts/${encodeURIComponent(id)}`, {
      enabled: !enabled,
    });
    reload();
  };
  return html`<${CardAction}
    label=${`${enabled ? 'Disable' : 'Enable'} ${label}`}
    icon=${enabled ? 'pause' : 'play'}
    denied=${denied}
    onClick=${toggle}
  />`;
};
