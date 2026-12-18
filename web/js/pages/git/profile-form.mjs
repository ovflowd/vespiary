import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons.mjs';
import {
  CheckField,
  ChipsField,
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

const SIGNING = [
  { value: 'none', label: 'Unsigned' },
  { value: 'ssh', label: 'SSH key held by Vespiary' },
  { value: 'gpg', label: 'GPG key held by Vespiary' },
  { value: 'signer', label: 'The commit signer on each node' },
];

/**
 * @typedef {object} ProfileDraft
 * @property {string} name - Its name
 * @property {string} userName - git user.name
 * @property {string} userEmail - git user.email
 * @property {string} signing - none, ssh, gpg or signer
 * @property {boolean} generate - Generate the key
 * @property {string} privateKey - A key to import
 * @property {string} accountId - The account to check the key with
 * @property {string} githubUser - The GitHub user who holds the key
 * @property {string[]} hosts - Hosts it is the default for
 * @property {boolean} isDefault - The default everywhere else
 */

/**
 * The request body for a draft.
 *
 * @param {ProfileDraft} draft - The form
 * @returns {Record<string, unknown>} The body
 */
const bodyOf = draft => {
  const held = draft.signing === 'ssh' || draft.signing === 'gpg';

  return {
    name: draft.name.trim(),
    userName: draft.userName.trim(),
    userEmail: draft.userEmail.trim(),
    signing: draft.signing,
    ...(held && draft.generate ? { generate: true } : {}),
    ...(held && !draft.generate ? { privateKey: draft.privateKey } : {}),
    ...(draft.accountId ? { accountId: draft.accountId } : {}),
    ...(draft.githubUser.trim() ? { githubUser: draft.githubUser.trim() } : {}),
    hosts: draft.hosts,
    isDefault: draft.isDefault,
  };
};

/**
 * The key fields of a profile that signs with a key Vespiary holds.
 *
 * @param {{ draft: ProfileDraft, set: (key: keyof ProfileDraft) => (value: any) => void }}
 * props - The form and its setter factory
 * @returns {Markup} The fields
 */
const KeyFields = ({ draft, set }) => {
  if (draft.signing !== 'ssh' && draft.signing !== 'gpg') {
    return null;
  }

  return html`<${CheckField}
      label="Generate a new key"
      checked=${draft.generate}
      onChange=${set('generate')}
    />
    ${
      draft.generate
        ? null
        : html`<${TextField}
            label="Private key, without a passphrase"
            multiline=${true}
            mono=${true}
            value=${draft.privateKey}
            onInput=${set('privateKey')}
            hint="Stored encrypted. Jobs never see it. They ask the daemon for signatures."
          />`
    }`;
};

/**
 * The fields of a new profile.
 *
 * @param {{ draft: ProfileDraft, set: (key: keyof ProfileDraft) => (value: any) => void, errors: Record<string, string>, accounts: any[] }}
 * props - The form, its setter factory, the field errors and the accounts
 * @returns {Markup} The fields
 */
const ProfileFields = ({ draft, set, errors, accounts }) =>
  html`<${TextField}
      label="Name"
      value=${draft.name}
      onInput=${set('name')}
      required=${true}
      placeholder="work"
    />
    <div class="row">
      <${TextField}
        label="user.name"
        value=${draft.userName}
        onInput=${set('userName')}
        required=${true}
      />
      <${TextField}
        label="user.email"
        value=${draft.userEmail}
        onInput=${set('userEmail')}
        required=${true}
        hint="A verified email of the account that holds the key"
        error=${errors.userEmail}
      />
    </div>
    <${SelectField}
      label="Signing"
      value=${draft.signing}
      onChange=${set('signing')}
      options=${SIGNING}
    />
    <${KeyFields} draft=${draft} set=${set} />
    <${SelectField}
      label="Check the key with"
      value=${draft.accountId}
      onChange=${set('accountId')}
      options=${[{ value: '', label: 'The default account of its first host' }, ...accounts.map((/** @type {any} */ account) => ({ value: account.id, label: `${account.label} (${account.host})` }))]}
    />
    ${
      draft.signing === 'none'
        ? null
        : html`<${TextField}
            label="GitHub user"
            value=${draft.githubUser}
            onInput=${set('githubUser')}
            placeholder="octocat"
            hint="Optional. The GitHub user who holds the key, so Check can find it without an account. Not needed with a GitHub noreply email."
            error=${errors.githubUser}
          />`
    }
    <${ChipsField}
      label="Default profile for these hosts"
      values=${draft.hosts}
      onChange=${set('hosts')}
      placeholder="github.com"
    />
    <${CheckField}
      label="Default profile everywhere else"
      checked=${draft.isDefault}
      onChange=${set('isDefault')}
    />`;

/**
 * Adds a commit profile; one with a key then shows the key to register.
 *
 * @param {{ accounts: any[], onDone: () => void }} props - The accounts to
 * check keys with, and the close handler
 * @returns {Markup} The form
 */
export const ProfileForm = ({ accounts, onDone }) => {
  const [draft, set] = useDraft(
    /** @type {ProfileDraft} */ ({
      name: '',
      userName: '',
      userEmail: '',
      signing: 'ssh',
      generate: true,
      privateKey: '',
      accountId: '',
      githubUser: '',
      hosts: [],
      isDefault: true,
    })
  );
  const [created, setCreated] = useState(/** @type {any} */ (null));
  const submit = useSubmit(async () => {
    const profile = await api.post('/git/profiles', bodyOf(draft));
    if (profile.publicKey && profile.signing !== 'signer') {
      setCreated(profile);
    } else {
      onDone();
    }
  });
  if (created) {
    const what = created.signing === 'gpg' ? 'a GPG key' : 'an SSH signing key';

    return html`<${PublicKey}
        value=${created.publicKey}
        what=${`${what} of the account whose verified email is ${created.userEmail}`}
      />
      <${FormActions}>
        <button type="button" class="primary" onClick=${onDone}>Done</button>
      <//>`;
  }

  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    <${ProfileFields}
      draft=${draft}
      set=${set}
      errors=${submit.errors}
      accounts=${accounts}
    />
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <button type="button" onClick=${onDone}>Cancel</button>
      <${SubmitButton} busy=${submit.busy} disabled=${!draft.name.trim()}
        >Add<//
      >
    <//>
  </form>`;
};
