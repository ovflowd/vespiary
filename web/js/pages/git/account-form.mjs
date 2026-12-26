import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { useDialogSubmit } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import {
  createWithDraft,
  draftFields,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';
import {
  ClientIdField,
  DeviceProgress,
  ready,
  SIGN_IN_HINTS,
  signInMethods,
  startBody,
} from './device-sign-in.mjs';
import { PublicKey } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

const HOST_TYPES = ['github', 'gitlab', 'gitea', 'generic'];

const SIGN_IN_METHODS = signInMethods('Sign in with device code');

/** Methods that sign in with a code instead of taking a secret. */
const SIGN_IN = new Set(SIGN_IN_METHODS.map(method => method.value));

const METHODS = [
  {
    value: 'github-app',
    label: 'GitHub App (one-hour token per job, safest)',
  },
  { value: 'token', label: 'Access token (fine-grained PAT, GitLab, Gitea)' },
  { value: 'ssh', label: 'SSH key (deploy key or user key)' },
];

/** What each method needs, shown under the method. */
export const HINTS = /** @type {Record<string, string>} */ ({
  'github-app':
    'Create a GitHub App with Contents (read and write), Metadata (read) and, if jobs use gh, Pull requests (read and write). Install it on the repositories and paste its private key.',
  token:
    'GitHub: a fine-grained token with Contents (read and write) on the repositories. GitLab: write_repository, plus api to give jobs glab. Gitea: write:repository.',
  ssh: 'Generate a key and add its public key as a deploy key with write access, or import an existing key that has no passphrase.',
  ...SIGN_IN_HINTS,
});

/**
 * The methods a host type offers.
 *
 * @param {string} hostType - The host type
 * @returns {{ value: string, label: string }[]} The methods
 */
export const methodsFor = hostType =>
  hostType === 'github' || hostType === 'gitlab'
    ? [...SIGN_IN_METHODS, ...METHODS]
    : METHODS;

/**
 * The draft with a method its host type offers, since changing the type
 * can leave a sign-in picked where there is none.
 *
 * @param {AccountDraft} draft - The form
 * @returns {AccountDraft} The draft
 */
const withValidMethod = draft =>
  methodsFor(draft.hostType).some(method => method.value === draft.method)
    ? draft
    : { ...draft, method: 'token' };

/**
 * @typedef {object} AccountDraft
 * @property {string} label - Its name
 * @property {string} host - The host
 * @property {string} hostType - github, gitlab, gitea or generic
 * @property {string} method - cli or oauth (sign in with a code),
 * github-app, token or ssh
 * @property {string} clientId - The app's client id, for a sign-in
 * @property {string} username - HTTPS username
 * @property {string} appId - The GitHub App id
 * @property {string} secret - The token or key
 * @property {boolean} generate - Generate an SSH key
 * @property {boolean} isDefault - The host's default
 */

/**
 * The request body for a draft.
 *
 * @param {AccountDraft} draft - The form
 * @returns {Record<string, unknown>} The body
 */
const bodyOf = draft => ({
  label: draft.label.trim(),
  host: draft.host.trim(),
  hostType: draft.hostType,
  method: draft.method,
  ...(draft.username.trim() ? { username: draft.username.trim() } : {}),
  ...(draft.appId.trim() ? { appId: draft.appId.trim() } : {}),
  ...(draft.generate ? { generate: true } : { secret: draft.secret }),
  isDefault: draft.isDefault,
});

/**
 * The method-specific fields.
 *
 * @param {{ draft: AccountDraft, set: (key: keyof AccountDraft) => (value: any) => void }}
 * props - The form and its setter factory
 * @returns {Markup} The fields
 */
const CredentialFields = ({ draft, set }) => {
  if (SIGN_IN.has(draft.method)) {
    return html`<${ClientIdField}
      method=${draft.method}
      hostType=${draft.hostType}
      value=${draft.clientId}
      onInput=${set('clientId')}
    />`;
  }

  const keyed = draft.method !== 'token';

  return html`${draft.method === 'github-app' ? html`<${TextField} label="App id" value=${draft.appId} onInput=${set('appId')} required=${true} />` : null}
  ${draft.method === 'token' ? html`<${TextField} label="Username" value=${draft.username} onInput=${set('username')} placeholder="host default" />` : null}
  ${draft.method === 'ssh' ? html`<${CheckField} label="Generate a new key" checked=${draft.generate} onChange=${set('generate')} />` : null}
  ${
    draft.generate && draft.method === 'ssh'
      ? null
      : html`<${TextField}
          label=${keyed ? 'Private key' : 'Token'}
          type=${keyed ? 'text' : 'password'}
          multiline=${keyed}
          mono=${true}
          value=${draft.secret}
          onInput=${set('secret')}
          required=${true}
          hint="Stored encrypted and never shown again."
        />`
  }`;
};

/**
 * The fields of a new account.
 *
 * @param {{ draft: AccountDraft, set: (key: keyof AccountDraft) => (value: any) => void, errors: Record<string, string> }}
 * props - The form, its setter factory and the field errors
 * @returns {Markup} The fields
 */
const AccountFields = ({ draft, set, errors }) =>
  html`<${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      required=${true}
      placeholder="work"
      error=${errors.label}
    />
    <div class="form-grid">
      <${TextField}
        label="Host"
        value=${draft.host}
        onInput=${set('host')}
        required=${true}
      />
      <${SelectField}
        label="Kind"
        value=${draft.hostType}
        onChange=${set('hostType')}
        options=${HOST_TYPES}
      />
    </div>
    <${SelectField}
      label="Method"
      value=${draft.method}
      onChange=${set('method')}
      options=${methodsFor(draft.hostType)}
      hint=${HINTS[draft.method]}
    />
    <${CredentialFields} draft=${draft} set=${set} />
    <${CheckField}
      label="Default account for this host"
      checked=${draft.isDefault}
      onChange=${set('isDefault')}
    />`;

/** The host a host type's form starts with. */
const DEFAULT_HOSTS = /** @type {Record<string, string>} */ ({
  github: 'github.com',
  gitlab: 'gitlab.com',
});

/**
 * Adds the account, or starts its sign-in.
 *
 * @param {AccountDraft} draft - The form
 * @returns {Promise<any>} The account, or the started sign-in
 */
const send = async draft => {
  if (SIGN_IN.has(draft.method)) {
    const started = await api.post('/git/device', startBody(draft));

    return started;
  }

  const account = await api.post('/git/accounts', bodyOf(draft));

  return account;
};

/**
 * @param {{ account: any, signIn: boolean, setAccount: (account: null) => void, onDone: () => void }} props - The new account or sign-in session
 * @returns {Markup} The sign-in flow or key to register
 */
const CreatedAccount = ({ account, signIn, setAccount, onDone }) =>
  signIn
    ? html`<${DeviceProgress}
        session=${account}
        setSession=${setAccount}
        onDone=${onDone}
      />`
    : html`<${PublicKey}
          value=${account.publicKey}
          what="a deploy key with write access (or a user SSH key)"
        />
        <${FormActions}>
          <button type="button" class="primary" onClick=${onDone}>Done</button>
        <//>`;

/**
 * Adds a git account; an SSH account then shows its public key, and a
 * sign-in the code to enter.
 *
 * @param {{ onDone: () => void, onCancel?: () => void, hostType?: string }}
 * props - Called when finished, on cancel (`onDone` by default), and the
 * host type picked first
 * @returns {Markup} The form
 */
export const AccountForm = ({
  onDone,
  onCancel = onDone,
  hostType = 'github',
}) => {
  const edits = useGitAccountDraft(hostType);
  const raw = /** @type {AccountDraft} */ (edits.values);
  const { set } = edits;
  const draft = withValidMethod(raw);
  const signIn = SIGN_IN.has(draft.method);
  const [created, setCreated] = useState(/** @type {any} */ (null));
  const submit = useDialogSubmit(
    () =>
      createWithDraft(edits, values =>
        send(withValidMethod(/** @type {AccountDraft} */ (values)))
      ),
    added => {
      if (!added) {
        return;
      }
      if (signIn || added.publicKey) {
        setCreated(added);
      } else if (!edits.isDirty()) {
        onDone();
      }
    }
  );
  if (created) {
    return html`<${CreatedAccount}
      ...${{ signIn, onDone }}
      account=${created}
      setAccount=${setCreated}
    />`;
  }

  return html`<${SubmitForm}
    class=${signIn ? 'stack device-dialog' : 'stack'}
    submission=${submit}
  >
    <${AccountFields} draft=${draft} set=${set} errors=${submit.errors} />
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <button
        type="button"
        onClick=${() => {
          edits.discard();
          onCancel();
        }}
      >
        Cancel
      </button>
      <${GitLoginTool} method=${draft.method} hostType=${draft.hostType}
        ><${SubmitButton}
          busy=${submit.busy}
          disabled=${signIn ? !ready(draft) : !draft.label.trim()}
          >${signIn ? 'Get a code' : 'Add'}<//
        ><//
      >
    <//>
  <//>`;
};

/**
 * @param {string} hostType - Default Git host type
 * @returns {ReturnType<typeof useDraftForm>} The editable account fields and
 * draft lifecycle controls
 */
function useGitAccountDraft(hostType) {
  const initial = {
    label: '',
    host: DEFAULT_HOSTS[hostType] ?? '',
    hostType,
    method: DEFAULT_HOSTS[hostType] ? 'cli' : 'token',
    username: '',
    appId: '',
    secret: '',
    clientId: '',
    generate: true,
    isDefault: true,
  };
  return useDraftForm({
    key: 'git-account-create',
    entityId: hostType,
    serverValue: initial,
    fields: draftFields(initial, ['secret']),
  });
}
