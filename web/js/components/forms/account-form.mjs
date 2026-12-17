import { useState } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { ACCOUNT_PROVIDERS, AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { numberInput } from '../../lib/format.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { SelectField, TextField } from '../fields.mjs';
import { FormFooter } from './form-footer.mjs';

/** @import { AuthKind, Markup, ProviderInfo } from '../../types.d.ts' */

const PROVIDER_OPTIONS = ACCOUNT_PROVIDERS.map(item => ({
  value: item.id,
  label: item.label,
}));

/**
 * A provider that takes accounts, by id, else the first one.
 *
 * @param {string} id - The provider id
 * @returns {ProviderInfo | undefined} Its dashboard info
 */
const accountProvider = id =>
  ACCOUNT_PROVIDERS.find(item => item.id === id) ?? ACCOUNT_PROVIDERS[0];

/**
 * The secret field of an API key or OAuth token account.
 *
 * @param
 * {{ kind: string, value: string, onInput: (value: string) => void, error?: string }}
 * props - Credential kind, typed secret, change handler and its error
 * @returns {Markup} The field, or nothing for a CLI login
 */
const SecretField = ({ kind, value, onInput, error }) => {
  if (kind === 'cli_login') {
    return null;
  }

  return html`<${TextField}
    label=${kind === 'api_key' ? 'API key' : 'OAuth token'}
    type="password"
    value=${value}
    onInput=${onInput}
    required=${true}
    autocomplete="new-password"
    mono=${true}
    hint="Stored encrypted with the master key; it is never shown again."
    error=${error}
  />`;
};

/** @typedef {{ label: string, secret: string, weight: string }} AccountDraft */

/**
 * The label and weight of a new account.
 *
 * @param
 * {{ draft: AccountDraft, set: (key: keyof AccountDraft) => (value: string) => void, errors: Record<string, string> }}
 * props - Field values, a setter factory and field errors
 * @returns {Markup} The fields
 */
const LabelAndWeight = ({ draft, set, errors }) =>
  html`<div class="form-grid">
    <${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      placeholder="e.g. team key"
      error=${errors.label}
    />
    <${TextField}
      label="Weight"
      type="number"
      min=${1}
      max=${1000}
      value=${draft.weight}
      onInput=${set('weight')}
      hint="Accounts with a higher weight are picked more often."
      error=${errors.weight}
    />
  </div>`;

/**
 * Adds a provider account (API key, OAuth token or CLI login). POST /accounts.
 *
 * @param
 * {{ onDone: (account: any) => void, onCancel?: () => void, provider?: string }}
 * props - Called with the new account, cancel handler, and the provider picked
 * first
 * @returns {Markup} The form
 */
export const AccountForm = ({
  onDone,
  onCancel,
  provider: initialProvider = 'claude',
}) => {
  const [provider, setProvider] = useState(initialProvider);
  const info = accountProvider(provider);
  const kinds = Object.keys(info?.auth ?? {});
  const [authKind, setAuthKind] = useState(kinds[0] ?? 'api_key');
  const kind = kinds.includes(authKind) ? authKind : (kinds[0] ?? 'api_key');
  const [draft, set] = useDraft({ label: '', secret: '', weight: '1' });

  const form = useSubmit(async () => {
    const account = await api.post('/accounts', {
      provider,
      label:
        draft.label.trim() ||
        `${info?.label ?? provider} ${AUTH_KIND_LABELS[kind]}`,
      authKind: kind,
      secret: kind === 'cli_login' ? null : draft.secret,
      weight: numberInput(draft.weight, 1),
    });
    toast('Account added.', 'ok');
    set('secret')('');
    onDone(account);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${provider}
        onChange=${setProvider}
        options=${PROVIDER_OPTIONS}
      />
      <${SelectField}
        label="Credential"
        value=${kind}
        onChange=${setAuthKind}
        options=${kinds.map(item => ({ value: item, label: AUTH_KIND_LABELS[item] ?? item }))}
        error=${form.errors.authKind}
      />
    </div>
    <p class="hint muted small">
      ${info?.auth[/** @type {AuthKind} */ (kind)]}
    </p>
    <${LabelAndWeight} draft=${draft} set=${set} errors=${form.errors} />
    <${SecretField}
      kind=${kind}
      value=${draft.secret}
      onInput=${set('secret')}
      error=${form.errors.secret}
    />
    <${FormFooter}
      busy=${form.busy}
      label="Add account"
      onCancel=${onCancel}
      error=${form.error}
    />
  </form>`;
};
