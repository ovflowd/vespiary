import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { ChipsField } from '../../components/chips-field.mjs';
import { useDialogSubmit } from '../../components/dialog.mjs';
import {
  DraftFieldScope,
  DraftStatus,
} from '../../components/draft-status.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { PublicKey } from './shared.mjs';

/** @import { Submission, Markup } from '../../types.d.ts' */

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
 * @property {string} originalSigning - Existing signing kind
 * @property {boolean} replace - Replace the existing key
 * @property {string} publicKey - Signer public key
 * @property {string} signerSocket - Signer socket
 * @property {boolean} generate - Generate the key
 * @property {string} privateKey - A key to import
 * @property {string} accountId - The account to check the key with
 * @property {string} githubUser - The GitHub user who holds the key
 * @property {string[]} hosts - Hosts it is the default for
 * @property {boolean} isDefault - The default everywhere else
 */

/**
 * Omit untouched overrides so only an explicit clear restores node defaults.
 *
 * @param {any} initial - Original profile
 * @param {ProfileDraft} draft - The form
 * @returns {Record<string, unknown>} Changed signer fields
 */
const signerFields = (initial, draft) => {
  const publicKey = draft.publicKey.trim();
  const socket = draft.signerSocket.trim();
  const previous = draft.originalSigning === 'signer' ? initial.publicKey : '';

  return {
    ...(publicKey !== previous ? { publicKey: publicKey || null } : {}),
    ...(socket !== (initial.signerSocket ?? '')
      ? { signerSocket: socket || null }
      : {}),
  };
};

/**
 * The request body for a draft.
 *
 * @param {any} initial - Profile when the editor opened
 * @param {ProfileDraft} draft - The form
 * @returns {Record<string, unknown>} The body
 */
const bodyOf = (initial, draft) => {
  const held =
    (draft.signing === 'ssh' || draft.signing === 'gpg') &&
    (draft.replace || draft.signing !== draft.originalSigning);

  return {
    name: draft.name.trim(),
    userName: draft.userName.trim(),
    userEmail: draft.userEmail.trim(),
    ...(initial.id ? { expectedUpdatedAt: initial.updatedAt } : {}),
    ...(draft.signing !== draft.originalSigning
      ? { signing: draft.signing }
      : {}),
    ...(held && draft.generate ? { generate: true } : {}),
    ...(held && !draft.generate ? { privateKey: draft.privateKey } : {}),
    ...(draft.signing === 'signer' ? signerFields(initial, draft) : {}),
    accountId: draft.accountId || null,
    githubUser: draft.githubUser.trim() || null,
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
  if (draft.signing === 'signer') {
    return html`<${TextField}
        label="Signer public key"
        value=${draft.publicKey}
        onInput=${set('publicKey')}
        placeholder="Use the node’s public key"
      />
      <${TextField}
        label="Signer socket"
        value=${draft.signerSocket}
        onInput=${set('signerSocket')}
        placeholder="Use the node’s socket"
      />`;
  }
  if (draft.signing === 'none') {
    return null;
  }

  const same = draft.signing === draft.originalSigning;
  const replace = same
    ? html`<${CheckField}
        label="Replace the existing key"
        checked=${draft.replace}
        onChange=${set('replace')}
      />`
    : null;
  if (same && !draft.replace) {
    return replace;
  }

  return html`${replace}<${CheckField}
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
 * The identity, signing settings and defaults.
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
    <div class="form-grid">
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
 * Prefills public fields only, leaving any held key untouched.
 *
 * @param {any} initial - Existing profile or empty object
 * @returns {ProfileDraft} Editable values
 */
const draftOf = initial => ({
  name: initial.name ?? '',
  userName: initial.userName ?? '',
  userEmail: initial.userEmail ?? '',
  signing: initial.signing ?? 'ssh',
  originalSigning: initial.signing ?? '',
  publicKey: initial.signing === 'signer' ? initial.publicKey : '',
  signerSocket: initial.signerSocket ?? '',
  replace: false,
  generate: true,
  privateKey: '',
  accountId: initial.accountId ?? '',
  githubUser: initial.githubUser ?? '',
  hosts: initial.hosts ?? [],
  isDefault: initial.isDefault ?? true,
});

/**
 * Saves a commit profile and shows any new key to register.
 *
 * @param {{ profile?: any, accounts: any[], onDone: () => void }} props - The accounts to
 * check keys with, and the close handler
 * @returns {Markup} The form
 */
export const ProfileForm = ({ profile: source, accounts, onDone }) => {
  const initial = source ?? {};
  const values = draftOf(initial);
  const edits = useDraftForm({
    key: 'git-profile',
    entityId: initial.id,
    serverValue: values,
    fields: draftFields(values, ['privateKey']),
  });
  const draft = /** @type {ReturnType<typeof draftOf>} */ (edits.values);
  const { set } = edits;
  const [created, setCreated] = useState(/** @type {any} */ (null));
  const submit = useProfileSubmit(edits, { initial, onDone, setCreated });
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

  return html`<${SubmitForm} class="stack" submission=${submit}>
    <${DraftFieldScope.Provider} value=${{ form: edits, path: 'hosts' }}>
      <${ProfileFields}
        draft=${draft}
        set=${set}
        errors=${submit.errors}
        accounts=${accounts}
    /><//>
    ${initial.hasKey && (draft.signing !== initial.signing || draft.replace) ? html`<p>Saving will delete the existing private key.</p>` : null}
    <${DraftStatus} form=${edits} />
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <button
        type="button"
        onClick=${() => {
          edits.discard();
          onDone();
        }}
      >
        Cancel
      </button>
      <${SubmitButton} busy=${submit.busy} disabled=${!draft.name.trim()}
        >${initial.id ? 'Save' : 'Add'}<//
      >
    <//>
  <//>`;
};

/** @param {ReturnType<typeof useDraftForm>} edits - Signing profile draft
 * @param {{initial:any,onDone:()=>void,setCreated:(profile:any)=>void}} options - Profile and completion
 * @returns {Submission} Submission state and handlers for saving a Git profile
 */
function useProfileSubmit(edits, { initial, onDone, setCreated }) {
  return useDialogSubmit(
    async () => {
      /** @type {any} */
      let profile;
      const saved = await edits.save(
        async ({ values }) => {
          const body = bodyOf(
            initial,
            /** @type {ReturnType<typeof draftOf>} */ (values)
          );
          if (initial.id) {
            profile = await api.patch(
              `/git/profiles/${encodeURIComponent(initial.id)}`,
              body
            );
            return { value: draftOf(profile) };
          }
          profile = await api.post('/git/profiles', body);
        },
        { reset: !initial.id, unchanged: !initial.id }
      );
      return saved ? profile : null;
    },
    profile => {
      if (!profile) {
        return;
      }
      if (
        profile.publicKey &&
        profile.publicKey !== initial.publicKey &&
        profile.signing !== 'signer'
      ) {
        setCreated(profile);
      } else if (!edits.isDirty()) {
        onDone();
      }
    }
  );
}
