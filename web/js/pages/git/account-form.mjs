import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons.mjs';
import {
  CheckField,
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { FormError } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useDraft, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { PublicKey } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

const HOST_TYPES = ['github', 'gitlab', 'gitea', 'generic'];

const METHODS = [
  {
    value: 'github-app',
    label: 'GitHub App (one-hour tokens per job; safest)',
  },
  { value: 'token', label: 'Access token (fine-grained PAT, GitLab, Gitea)' },
  { value: 'ssh', label: 'SSH key (deploy key or user key)' },
];

/** What each method needs, shown under the method. */
const HINTS = /** @type {Record<string, string>} */ ({
  'github-app':
    'Create a GitHub App with Contents (read and write), Metadata (read) and, for gh in jobs, Pull requests (read and write); install it on the repositories and paste its private key.',
  token:
    'GitHub: a fine-grained token with Contents (read and write) on the repositories. GitLab: write_repository, plus api to give jobs glab. Gitea: write:repository.',
  ssh: 'Generate a key here and add its public half as a deploy key with write access, or import an existing key without a passphrase.',
});

/**
 * @typedef {object} AccountDraft
 * @property {string} label - Its name
 * @property {string} host - The host
 * @property {string} hostType - github, gitlab, gitea or generic
 * @property {string} method - github-app, token or ssh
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
  const keyed = draft.method !== 'token';

  return html`${draft.method === 'github-app' ? html`<${TextField} label="App id" value=${draft.appId} onInput=${set('appId')} required=${true} />` : null}
  ${draft.method === 'token' ? html`<${TextField} label="Username" value=${draft.username} onInput=${set('username')} placeholder="per host default" />` : null}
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
          hint="Stored encrypted; it is never shown again."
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
    <div class="row">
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
      options=${METHODS}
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
 * Adds a git account; an SSH account then shows its public key.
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
  const [draft, set] = useDraft(
    /** @type {AccountDraft} */ ({
      label: '',
      host: DEFAULT_HOSTS[hostType] ?? '',
      hostType,
      method: hostType === 'github' ? 'github-app' : 'token',
      username: '',
      appId: '',
      secret: '',
      generate: true,
      isDefault: true,
    })
  );
  const [created, setCreated] = useState(/** @type {any} */ (null));
  const submit = useSubmit(async () => {
    const account = await api.post('/git/accounts', bodyOf(draft));
    if (account.publicKey) {
      setCreated(account);
    } else {
      onDone();
    }
  });
  if (created) {
    return html`<${PublicKey}
        value=${created.publicKey}
        what="a deploy key with write access (or an SSH key of the user)"
      />
      <${FormActions}>
        <button type="button" class="primary" onClick=${onDone}>Done</button>
      <//>`;
  }

  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    <${AccountFields} draft=${draft} set=${set} errors=${submit.errors} />
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <button type="button" onClick=${onCancel}>Cancel</button>
      <${SubmitButton} busy=${submit.busy} disabled=${!draft.label.trim()}
        >Add<//
      >
    <//>
  </form>`;
};
