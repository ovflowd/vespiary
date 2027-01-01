import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { DeviceSignInLayout } from '../../components/device-sign-in-layout.mjs';
import { useDialogSubmit } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import { useQrCode } from '../../components/qr-code.mjs';
import { SignInResult } from '../../components/sign-in-result.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { loginEnded, loginStatus } from '../../lib/login.mjs';
import { toastError } from '../../lib/toast.mjs';
import {
  createWithDraft,
  draftFields,
  useDraftForm,
} from '../../lib/use-draft-form.mjs';
import { usePoll } from '../../lib/use-poll.mjs';

/** @import { Markup } from '../../types.d.ts' */

const POLL_MS = 3000;

/**
 * The calls that go on with a sign-in. A person's own account has others.
 *
 * @typedef {object} SignInCalls
 * @property {(id: string, signal: AbortSignal) => Promise<any>} poll - Where it is
 * @property {(id: string, signal: AbortSignal) => Promise<any>} qr - Its link as a QR code
 * @property {(id: string) => Promise<any>} cancel - Ends it
 */

/** @type {SignInCalls} */
const SHARED = {
  /**
   * @param {string} id - The sign-in
   * @param {AbortSignal} signal - Cancels the request
   * @returns {Promise<any>} The state of the sign-in.
   */
  poll: (id, signal) =>
    api.post(`/git/device/${encodeURIComponent(id)}/poll`, undefined, {
      signal,
    }),
  /**
   * @param {string} id - The sign-in
   * @param {AbortSignal} signal - Cancels the request
   * @returns {Promise<any>} The QR code of the sign-in.
   */
  qr: (id, signal) =>
    api.get(`/git/device/${encodeURIComponent(id)}/qr?format=svg`, { signal }),
  /**
   * @param {string} id - The sign-in
   * @returns {Promise<any>} Settles once the sign-in is cancelled.
   */
  cancel: id => api.del(`/git/device/${encodeURIComponent(id)}`),
};

/**
 * Lists device flows for both new accounts and reauthorization.
 *
 * @param {string} [cliLabel] - Label for the node's CLI flow
 * @returns {{value: string, label: string}[]} The choices
 */
export const signInMethods = (cliLabel = 'Device code') => [
  { value: 'cli', label: cliLabel },
  { value: 'oauth', label: 'Device code with your own app (client ID)' },
];

/**
 * Polls a waiting sign-in until it ends.
 *
 * @param {any} session - The started session, or null
 * @param {(session: any) => void} update - Stores the latest state
 * @param {SignInCalls} calls - Where it is asked for
 * @returns {void}
 */
const useFollow = (session, update, calls) => {
  usePoll(
    async signal => {
      try {
        const next = await calls.poll(session.id, signal);
        update(next);

        return next?.state === 'waiting';
      } catch (error) {
        if (!signal.aborted) {
          toastError(error);
        }

        return false;
      }
    },
    session?.state === 'waiting' ? POLL_MS : null,
    [session?.id]
  );
};

/**
 * The code to enter, while the sign-in waits, with the link's QR code for a
 * phone, and its outcome.
 *
 * @param {{ session: any, calls: SignInCalls, onDone: () => void, onRetry: () => void }} props - The
 * session, its calls, the close handler and what starts over
 * @returns {Markup} The status
 */
const Waiting = ({ session, calls, onDone, onRetry }) => {
  const qr = useQrCode(
    session.state === 'waiting' ? session.verificationUri : null,
    signal => calls.qr(session.id, signal)
  );
  const cancel = useDialogSubmit(async () => {
    try {
      await calls.cancel(session.id);
    } catch (error) {
      toastError(error);
    }
  }, onDone);
  if (loginEnded(session)) {
    const linked = session.login
      ? `Linked ${session.login} on ${session.host}`
      : null;

    return html`<${DeviceSignInLayout}
      ><${SignInResult}
        session=${session}
        done=${linked ?? `Signed in to ${session.host}`}
        next=${linked && 'If that is not your account, unlink it.'}
        onClose=${onDone}
        onRetry=${onRetry}
    /><//>`;
  }

  return html`<${DeviceSignInLayout}
    status=${{ ...loginStatus(session), label: session.state, text: 'Confirm sign-in on the host.' }}
    url=${session.verificationUri}
    qr=${qr}
    code=${session.userCode}
  >
    ${session.detail ? html`<p class="muted small">${session.detail}</p>` : null}
    <${SubmitForm} submission=${cancel}>
      <${FormActions}><button type="submit">Cancel</button><//>
    <//>
  <//>`;
};

/** What each way of signing in needs, in a line. */
export const SIGN_IN_HINTS = /** @type {Record<string, string>} */ ({
  cli: "You get a code to enter on the host's website. No app to register: the node signs in with GitHub's or GitLab's own command-line tool (gh, or glab on GitLab 17.9 or later). A self-managed GitLab needs that tool's OAuth application, or the client ID of one of its own.",
  oauth:
    'Enter the client id of a GitHub App or OAuth app with device flow enabled. On GitLab 17.3 or later, use an OAuth application. GitHub App tokens expire after eight hours.',
});

/**
 * The client id field: required for an app's device flow, optional for
 * glab on a self-managed GitLab, absent for gh.
 *
 * @param {{ method: string, hostType: string, value: string, onInput: (value: string) => void }}
 * props - The method, the host type, the value and its setter
 * @returns {Markup} The field
 */
export const ClientIdField = ({ method, hostType, value, onInput }) => {
  if (method === 'cli' && hostType !== 'gitlab') {
    return null;
  }

  return html`<${TextField}
    label=${method === 'cli' ? 'Client id (optional)' : 'Client id'}
    value=${value}
    onInput=${onInput}
    required=${method !== 'cli'}
    mono=${true}
  />`;
};

/**
 * A started sign-in, followed until it ends: the code to enter, then how it
 * ended.
 *
 * @param {{ session: any, setSession: (session: null) => void, calls?: SignInCalls, onDone: () => void }} props - The
 * started session, its setter to start over, its calls (those of Vespiary's
 * accounts by default) and the close handler
 * @returns {Markup} The status
 */
export const DeviceProgress = ({
  session,
  setSession,
  calls = SHARED,
  onDone,
}) => {
  const [current, setCurrent] = useState(session);
  useFollow(current, setCurrent, calls);

  return html`<${Waiting}
    session=${current}
    calls=${calls}
    onDone=${onDone}
    onRetry=${() => setSession(null)}
  />`;
};

/**
 * The fields of a device sign-in. An account signed in again keeps its
 * method.
 *
 * @param {{ draft: DeviceDraft, set: (key: keyof DeviceDraft) => (value: any) => void, again: boolean }}
 * props - The form, its setter factory and whether an account signs in again
 * @returns {Markup} The fields
 */
const DeviceFields = ({ draft, set, again }) =>
  html`${
      again
        ? null
        : html`<${SelectField}
            label="Sign in with"
            value=${draft.method}
            onChange=${set('method')}
            options=${signInMethods()}
          />`
    }
    <p class="small">${SIGN_IN_HINTS[draft.method]}</p>
    <${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      required=${true}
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
        options=${['github', 'gitlab']}
      />
    </div>
    <${ClientIdField}
      method=${draft.method}
      hostType=${draft.hostType}
      value=${draft.clientId}
      onInput=${set('clientId')}
    />
    <${CheckField}
      label="Default account for this host"
      checked=${draft.isDefault}
      onChange=${set('isDefault')}
    />`;

/**
 * @typedef {object} DeviceDraft
 * @property {string} label - The account's label
 * @property {string} host - The host
 * @property {string} hostType - github or gitlab
 * @property {string} method - cli (gh or glab) or oauth (an app)
 * @property {string} clientId - The app's client id
 * @property {boolean} isDefault - The host's default
 */

/**
 * The draft a sign-in starts from: the account's own fields when it signs
 * in again, gh or glab otherwise.
 *
 * @param {any} account - The account to sign in again, if any
 * @returns {DeviceDraft} The draft
 */
const initialDraft = account => ({
  label: account?.label ?? '',
  host: account?.host ?? 'github.com',
  hostType: account?.hostType ?? 'github',
  method: account?.method === 'oauth' ? 'oauth' : 'cli',
  clientId: account?.method === 'oauth' ? (account.clientId ?? '') : '',
  isDefault: account?.isDefault ?? true,
});

/**
 * What `POST /git/device` gets for a draft.
 *
 * @param {DeviceDraft} draft - The form
 * @param {string | null} [apiUrl] - The account's API, when not the default
 * @returns {Record<string, unknown>} The body
 */
export const startBody = (draft, apiUrl = null) => {
  const clientId =
    draft.method === 'cli' && draft.hostType !== 'gitlab'
      ? ''
      : draft.clientId.trim();

  return {
    label: draft.label.trim(),
    host: draft.host.trim(),
    hostType: draft.hostType,
    method: draft.method,
    ...(clientId ? { clientId } : {}),
    ...(apiUrl ? { apiUrl } : {}),
    isDefault: draft.isDefault,
  };
};

/**
 * Whether a draft has what its sign-in needs.
 *
 * @param {Pick<DeviceDraft, 'label' | 'method' | 'clientId'>} draft - The
 * form
 * @returns {boolean} True when it can start
 */
export const ready = draft =>
  Boolean(draft.label.trim()) &&
  (draft.method !== 'oauth' || Boolean(draft.clientId.trim()));

/**
 * Signs an account in with a device code: gh or glab's on the node, or the
 * OAuth device flow of an app. Vespiary shows a code, the person enters it at
 * the host, and the token is stored without anyone pasting it. Given an
 * account, it signs that one in again; the account keeps the client secret it
 * has.
 *
 * @param {{ account?: any, onDone: () => void }} props - The account to sign
 * in again, if any, and what is called when finished
 * @returns {Markup} The form, then the code
 */
export const DeviceSignIn = ({ account, onDone }) => {
  const initial = initialDraft(account);
  const edits = useDraftForm({
    key: 'git-device',
    entityId: account?.id,
    serverValue: initial,
    fields: draftFields(initial, ['clientSecret']),
  });
  const draft = /** @type {DeviceDraft} */ (edits.values);
  const { set } = edits;
  const [session, setSession] = useState(/** @type {any} */ (null));
  const submit = useDialogSubmit(
    () =>
      createWithDraft(edits, values =>
        api.post(
          '/git/device',
          startBody(/** @type {DeviceDraft} */ (values), account?.apiUrl)
        )
      ),
    setSession
  );
  if (session) {
    return html`<${DeviceProgress} ...${{ session, setSession, onDone }} />`;
  }

  return html`<${SubmitForm} class="stack device-dialog" submission=${submit}>
    <${DeviceFields} draft=${draft} set=${set} again=${Boolean(account)} />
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
      <${GitLoginTool} method=${draft.method} hostType=${draft.hostType}
        ><${SubmitButton} busy=${submit.busy} disabled=${!ready(draft)}
          >Get a code<//
        ><//
      >
    <//>
  <//>`;
};
