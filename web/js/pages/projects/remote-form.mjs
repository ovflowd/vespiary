import { useDialogSubmit } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { REMOTE_KINDS, remoteBody } from '../../lib/project-sources.mjs';
import { toast } from '../../lib/toast.mjs';
import {
  createWithDraft,
  draftFields,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';

/** @import { Markup } from '../../types.d.ts' */

const PROTECTIONS = [
  { value: 'encrypt', label: 'Encrypt (SMB3, default)' },
  { value: 'sign', label: 'Sign only, for servers that cannot encrypt' },
];

/**
 * The Samba share, domain and protection fields.
 *
 * @param {{ draft: Record<string, string>, set: (key: string) => (value: string) => void, errors: Record<string, string> }}
 * props - The draft, its setter factory and inline errors
 * @returns {Markup} The fields
 */
const SambaFields = ({ draft, set, errors }) =>
  html`<div class="form-grid">
      <${TextField}
        label="Share"
        value=${draft.share}
        onInput=${set('share')}
        required=${true}
        placeholder="docs"
        error=${errors.share}
      />
      <${TextField}
        label="Domain"
        value=${draft.domain}
        onInput=${set('domain')}
        placeholder="WORKGROUP"
        error=${errors.domain}
      />
    </div>
    <${SelectField}
      label="Protection"
      value=${draft.protection}
      onChange=${set('protection')}
      options=${PROTECTIONS}
      hint="Signing alone does not hide the traffic. The security docs list it as a loosened default."
    />`;

/**
 * The credential: a private key or a password for SSH, a password for Samba.
 *
 * @param {{ draft: Record<string, string>, set: (key: string) => (value: string) => void, errors: Record<string, string> }}
 * props - The draft, its setter factory and inline errors
 * @returns {Markup} The fields
 */
const CredentialFields = ({ draft, set, errors }) =>
  html`${
      draft.kind === 'smb'
        ? null
        : html`<${TextField}
            label="Private key"
            value=${draft.privateKey}
            onInput=${set('privateKey')}
            multiline=${true}
            rows=${4}
            mono=${true}
            spellcheck=${false}
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
            hint="Stored encrypted and never shown again. Leave it empty to use a password instead."
            error=${errors.privateKey}
          />`
    }
    <${TextField}
      label="Password"
      type="password"
      value=${draft.password}
      onInput=${set('password')}
      autocomplete="new-password"
      error=${errors.password}
    />`;

/**
 * Host, port, user and root folder.
 *
 * @param {{ draft: Record<string, string>, set: (key: string) => (value: string) => void, errors: Record<string, string> }}
 * props - The draft, its setter factory and inline errors
 * @returns {Markup} The fields
 */
const ServerFields = ({ draft, set, errors }) =>
  html`<div class="form-grid">
      <${TextField}
        label="Host"
        value=${draft.host}
        onInput=${set('host')}
        required=${true}
        placeholder="files.example.com"
        error=${errors.host}
      />
      <${TextField}
        label="Port"
        value=${draft.port}
        onInput=${set('port')}
        inputmode="numeric"
        placeholder=${draft.kind === 'smb' ? '445' : '22'}
        error=${errors.port}
      />
    </div>
    <div class="form-grid">
      <${TextField}
        label="User"
        value=${draft.user}
        onInput=${set('user')}
        required=${true}
        error=${errors.user}
      />
      <${TextField}
        label="Root folder"
        value=${draft.root}
        onInput=${set('root')}
        mono=${true}
        placeholder=${draft.kind === 'smb' ? 'top of the share' : 'login folder'}
        hint="Projects use folders under it."
        error=${errors.root}
      />
    </div>`;

/**
 * Adds an SFTP server, SCP server or Samba share. POST /sources/remotes.
 *
 * @param
 * {{ onDone: (remote: any) => void, onCancel: () => void, kind?: string }}
 * props - Called with the new remote, the cancel handler, and the kind picked
 * first
 * @returns {Markup} The form
 */
export const RemoteForm = ({ onDone, onCancel, kind = 'sftp' }) => {
  const edits = useRemoteDraft(kind);
  const { values: draft, set } = edits;
  const form = useDialogSubmit(
    () =>
      createWithDraft(edits, values =>
        api.post('/sources/remotes', remoteBody(values))
      ),
    remote => {
      if (!remote || edits.isDirty()) {
        return;
      }
      toast(
        remote.kind === 'smb'
          ? `${remote.name} added.`
          : `${remote.name} added. Pin its host key before using it.`,
        'ok'
      );
      onDone(remote);
    }
  );
  const fieldProps = { draft, set, errors: form.errors };

  return html`<${SubmitForm} submission=${form}>
    <div class="form-grid">
      <${TextField}
        label="Name"
        value=${draft.name}
        onInput=${(/** @type {string} */ value) => set('name')(value.toLowerCase())}
        required=${true}
        placeholder="web"
        error=${form.errors.name}
      />
      <${SelectField}
        label="Kind"
        value=${draft.kind}
        onChange=${set('kind')}
        options=${REMOTE_KINDS}
      />
    </div>
    <${ServerFields} ...${fieldProps} />
    ${draft.kind === 'smb' ? html`<${SambaFields} ...${fieldProps} />` : null}
    <${CredentialFields} ...${fieldProps} />
    <${FormFooter}
      busy=${form.busy}
      label="Add remote"
      onCancel=${() => {
        edits.discard();
        onCancel();
      }}
      error=${form.error}
    />
  <//>`;
};

/**
 * @param {string} kind - Default remote protocol
 * @returns {ReturnType<typeof useDraftForm>} Editable remote fields and their
 * draft lifecycle controls
 */
function useRemoteDraft(kind) {
  const initial = {
    name: '',
    kind,
    host: '',
    port: '',
    user: '',
    root: '',
    share: '',
    domain: '',
    protection: 'encrypt',
    privateKey: '',
    password: '',
  };
  return useDraftForm({
    key: 'remote-create',
    entityId: kind,
    serverValue: initial,
    fields: draftFields(initial, ['privateKey', 'password']),
  });
}
