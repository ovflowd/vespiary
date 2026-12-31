import { useState } from 'preact/hooks';

import { CardAction } from '../../components/card-actions.mjs';
import {
  DialogActions,
  Modal,
  useDialogSubmit,
} from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { LabelAndWeight } from '../../components/forms/account-form.mjs';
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
 * Enables or disables an account.
 *
 * @param {string} id - The account
 * @param {boolean} enabled - Whether jobs may use it
 * @returns {Promise<void>}
 */
export const enableAccount = async (id, enabled) => {
  await api.patch(`/accounts/${encodeURIComponent(id)}`, { enabled });
};

/**
 * Changes the account label and its share of automatic runs.
 *
 * @param {{ account: any, onDone: () => void, onCancel: () => void }} props
 * - The account, what to do after saving, and the cancel handler
 * @returns {Markup} The form
 */
export const AccountSettings = ({ account, onDone, onCancel }) => {
  const [draft, setDraft] = useState({
    label: String(account.label),
    weight: String(account.weight),
  });
  /** @param {'label'|'weight'} key - The field
   * @returns {(value: string) => void} Its change handler */
  const set = key => value =>
    setDraft(current => ({ ...current, [key]: value }));
  const form = useDialogSubmit(
    () =>
      saveAccount(account, {
        ...(draft.label.trim() !== account.label && { label: draft.label }),
        weight: draft.weight,
      }),
    saved => {
      toast(`Saved settings for ${saved.label}.`, 'ok');
      onDone();
    }
  );

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${LabelAndWeight} draft=${draft} set=${set} errors=${form.errors} />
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
    await enableAccount(id, !enabled);
    reload();
  };
  return html`<${CardAction}
    label=${`${enabled ? 'Disable' : 'Enable'} ${label}`}
    icon=${enabled ? 'pause' : 'play'}
    denied=${denied}
    onClick=${toggle}
  />`;
};
