import { api } from '../../lib/api.mjs';
import { ACCOUNT_PROVIDERS, AUTH_KIND_LABELS } from '../../lib/constants.mjs';
import { numberInput } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useAccounts } from '../../lib/resources.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { SelectField } from '../fields/select-field.mjs';
import { TextField } from '../fields/text-field.mjs';
import { ModelPicker } from '../model-popover.mjs';
import { FormFooter } from './form-footer.mjs';

/** @import { Submission } from '../../types.d.ts' */
/** @import { AuthKind, Markup, ProviderInfo } from '../../types.d.ts' */

/**
 * A provider that takes accounts, by id, else the first one.
 *
 * @param {string} id - The provider id
 * @returns {ProviderInfo | undefined} Its dashboard info
 */
const accountProvider = id =>
  ACCOUNT_PROVIDERS.find(item => item.id === id) ?? ACCOUNT_PROVIDERS[0];

/**
 * A label for a new account that no account has yet: the provider and
 * credential, numbered from the second one on.
 *
 * @param {string} base - Such as `Claude Code API key`
 * @param {string[]} taken - The labels in use
 * @returns {string} The label
 */
export const freeLabel = (base, taken) => {
  const used = new Set(taken.map(label => label.toLowerCase()));
  let label = base;
  for (let n = 2; used.has(label.toLowerCase()); n++) {
    label = `${base} ${n}`;
  }

  return label;
};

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
    hint="Stored encrypted with the master key and never shown again."
    error=${error}
  />`;
};

/**
 * How much of the automatic runs an account gets.
 *
 * @param
 * {{ value: string, onInput: (value: string) => void, required?: boolean, error?: string }}
 * props - The weight, its change handler, whether it must be filled in, and
 * its error
 * @returns {Markup} The field
 */
export const WeightField = props =>
  html`<${TextField}
    ...${props}
    label="Weight"
    type="number"
    min=${0}
    max=${1000}
    hint="Automatic runs are divided by weight and by the usage each account has left. Use 0 for pinned runs only."
  />`;

/**
 * The label and weight of an account. A form that only needs a name leaves
 * the weight at its default.
 *
 * @param
 * {{ draft: Record<string, any>, set: (key: 'label' | 'weight') => (value: string) => void, errors: Record<string, string>, suggested?: string, labelOnly?: boolean }}
 * props - Field values, a setter factory, field errors, the label an empty
 * one takes, for a new account, and whether to ask for nothing else
 * @returns {Markup} The fields
 */
export const LabelAndWeight = ({ draft, set, errors, suggested, labelOnly }) =>
  html`<div class="form-grid">
    <${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      required=${!suggested}
      placeholder=${suggested}
      hint=${suggested && 'Left empty, it takes the name shown.'}
      error=${errors.label}
    />
    ${
      labelOnly
        ? null
        : html`<${WeightField}
            value=${draft.weight}
            onInput=${set('weight')}
            required=${!suggested}
            error=${errors.weight}
          />`
    }
  </div>`;

/**
 * The provider and credential kind of a new account, and what that kind
 * needs.
 *
 * @param
 * {{ provider: string, setProvider: (value: string) => void, kind: string, kinds: string[], setKind: (value: string) => void, error?: string }}
 * props - The provider and its setter, the kind, the provider's kinds and
 * the kind's setter, and the kind's error
 * @returns {Markup} The fields and the hint
 */
const ProviderAndKind = ({
  provider,
  setProvider,
  kind,
  kinds,
  setKind,
  error,
}) => {
  const info = accountProvider(provider);
  return html`<div class="form-grid">
      <${ModelPicker}
        summary
        providerOnly
        account
        label="Provider"
        provider=${provider}
        value=""
        onProvider=${setProvider}
      />
      <${SelectField}
        label="Credential"
        value=${kind}
        onChange=${setKind}
        options=${kinds.map(item => ({ value: item, label: AUTH_KIND_LABELS[item] ?? item }))}
        error=${error}
      />
    </div>
    <p class="hint muted small">
      ${info?.auth[/** @type {AuthKind} */ (kind)]}
      ${info?.createKeyUrl && kind === 'api_key' ? html`${' '}<a href=${info.createKeyUrl} target="_blank" rel="noopener noreferrer">Create key</a>` : null}
    </p>`;
};

/**
 * Adds a provider account (API key, OAuth token or CLI login). POST /accounts.
 *
 * @param
 * {{ onDone: (account: any) => void, onCancel?: () => void, provider?: string, authKind?: AuthKind }}
 * props - Called with the new account, cancel handler, the provider picked
 * first, and a credential kind that leaves no choice of either
 * @returns {Markup} The form
 */
export const AccountForm = ({
  onDone,
  onCancel,
  provider: initialProvider = 'claude',
  authKind: fixedKind,
}) => {
  const edits = useNewAccount(initialProvider, fixedKind);
  const { values: draft, set } = edits;
  const { provider, authKind } = draft;
  const info = accountProvider(provider);
  const kinds = Object.keys(info?.auth ?? {});
  const kind = kinds.includes(authKind) ? authKind : (kinds[0] ?? 'api_key');
  const existing = useAccounts();
  const name = info?.label ?? provider;
  const suggested = freeLabel(
    fixedKind ? name : `${name} ${AUTH_KIND_LABELS[kind]}`,
    (existing.data?.accounts ?? []).map((/** @type {any} */ item) => item.label)
  );

  const form = useAccountSubmit(edits, {
    suggested,
    kind,
    reload: existing.reload,
    onDone,
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    ${
      fixedKind
        ? null
        : html`<${ProviderAndKind}
            provider=${provider}
            setProvider=${set('provider')}
            kind=${kind}
            kinds=${kinds}
            setKind=${set('authKind')}
            error=${form.errors.authKind}
          />`
    }
    <${LabelAndWeight}
      draft=${draft}
      set=${set}
      errors=${form.errors}
      suggested=${suggested}
      labelOnly=${Boolean(fixedKind)}
    />
    <${SecretField}
      kind=${kind}
      value=${draft.secrets?.[`${provider}.${kind}`] ?? ''}
      onInput=${(/** @type {string} */ secret) => set('secrets')({ ...draft.secrets, [`${provider}.${kind}`]: secret })}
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

/**
 * @param {string} initialProvider - Default provider for this entry point
 * @param {string} [fixedKind] - The credential kind of an entry point that
 * offers no choice
 * @returns {ReturnType<typeof useDraftForm>} The account draft initialized with the entry point's provider.
 */
function useNewAccount(initialProvider, fixedKind) {
  const initial = {
    provider: initialProvider,
    authKind: fixedKind ?? '',
    label: '',
    secrets: {},
    weight: '1',
  };
  return useDraftForm({
    key: 'account-create',
    entityId: fixedKind ? `${initialProvider}:${fixedKind}` : initialProvider,
    serverValue: initial,
    fields: draftFields(initial, ['secrets']),
  });
}

/** @param {ReturnType<typeof useDraftForm>} edits - Account draft
 * @param {{suggested:string,kind:string,reload:()=>Promise<void>,onDone:(account:any)=>void}} options - Creation callbacks
 * @returns {Submission} Submission state and handlers for creating the account.
 */
function useAccountSubmit(edits, { suggested, kind, reload, onDone }) {
  return useSubmit(async () => {
    let account;
    const saved = await edits.save(
      async ({ values }) => {
        account = await api.post('/accounts', {
          provider: values.provider,
          label: values.label.trim() || suggested,
          authKind: kind,
          secret:
            kind === 'cli_login'
              ? null
              : (values.secrets?.[`${values.provider}.${kind}`] ?? ''),
          weight: numberInput(values.weight, 1),
        });
      },
      { reset: true, unchanged: true }
    );
    if (saved) {
      toast('Account added.', 'ok');
      void reload();
      if (!edits.isDirty()) {
        onDone(account);
      }
    }
  });
}
