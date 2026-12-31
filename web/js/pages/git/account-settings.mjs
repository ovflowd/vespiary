import { CheckField } from '../../components/fields/check-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  SettingsForm,
  useSettingsForm,
} from '../integrations/settings-form.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { Edits } from '../integrations/settings-form.mjs' */

/**
 * Whether an account's credential was entered, so another can be entered here.
 * A sign-in is done again, an SSH key stays, and Edit permissions replaces a
 * managed one.
 *
 * @param {any} account - The account
 * @returns {boolean} True for a token or an App key of its own
 */
const takesCredential = account =>
  !account.connection && ['token', 'github-app'].includes(account.method);

/**
 * What the form shows of an account, and where its credential goes.
 *
 * @param {any} account - The account
 * @returns {Record<string, any>} The values
 */
const valuesOf = account => ({
  label: account.label,
  isDefault: account.isDefault,
  ...(takesCredential(account)
    ? { apiUrl: account.apiUrl ?? '', secret: account.apiUrl ?? '' }
    : {}),
});

/**
 * Sends what was edited.
 *
 * @param {any} account - The account
 * @param {{ label?: string, isDefault?: boolean, apiUrl?: string, secret?: string }}
 * edited - The edited values
 * @returns {Promise<any>} The changed account
 */
const send = ({ id }, { label, apiUrl, ...edited }) =>
  api.patch(`/git/accounts/${encodeURIComponent(id)}`, {
    ...edited,
    label: label?.trim(),
    apiUrl: apiUrl === undefined ? undefined : apiUrl.trim() || null,
  });

/**
 * Where the token or App key goes, and a new one. The service refuses a new
 * address without the credential.
 *
 * @param {{ account: any, edits: Edits, errors: Record<string, string> }}
 * props - The account, the form's values and its field errors
 * @returns {Markup} The fields
 */
const CredentialFields = ({ account, edits, errors }) => {
  const isKey = account.method === 'github-app';
  const what = isKey ? 'private key' : 'token';

  return html`${
      account.hostType === 'generic'
        ? null
        : html`<${TextField}
            label="API URL"
            type="url"
            value=${edits.values.apiUrl}
            onInput=${edits.set('apiUrl')}
            placeholder=${`default for ${account.host}`}
            hint=${`A new address needs the ${what} again.`}
            error=${errors.apiUrl}
          />`
    }
    <${TextField}
      label=${isKey ? 'Private key' : 'Token'}
      type="password"
      multiline=${isKey}
      mono=${true}
      spellcheck=${false}
      value=${edits.values.secret}
      onInput=${edits.set('secret')}
      placeholder="stored (leave empty to keep)"
      autocomplete="new-password"
      error=${errors.secret}
    />`;
};

/**
 * Changes a Git account: its label, whether it is its host's default and,
 * where one can be entered, its credential and the API address it goes to.
 *
 * @param {{ account: any, reload: () => Promise<void> }} props - The account,
 * and a reload
 * @returns {Markup} The form
 */
export const GitAccountSettings = ({ account, reload }) => {
  const { edits, form } = useSettingsForm({
    record: account,
    valuesOf,
    send,
    secrets: ['secret'],
    reload,
  });

  return html`<${SettingsForm} edits=${edits} form=${form}>
    <${TextField}
      label="Label"
      value=${edits.values.label}
      onInput=${edits.set('label')}
      required=${true}
      error=${form.errors.label}
    />
    <${CheckField}
      label="Default account for this host"
      checked=${edits.values.isDefault}
      onChange=${edits.set('isDefault')}
    />
    ${takesCredential(account) ? html`<${CredentialFields} account=${account} edits=${edits} errors=${form.errors} />` : null}
  <//>`;
};
