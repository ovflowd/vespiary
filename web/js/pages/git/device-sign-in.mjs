import { useState } from 'preact/hooks';

import { SubmitButton } from '../../components/buttons.mjs';
import {
  CheckField,
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { GitLoginTool } from '../../components/login-tool.mjs';
import {
  DeviceCode,
  QrCode,
  SIGN_IN_QR_ALT,
  useQrCode,
} from '../../components/qr-code.mjs';
import { FormError } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useDraft, usePoll, useSubmit } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { safeHref } from '../../lib/markdown/inline.mjs';
import { toastError } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

const POLL_MS = 3000;

/** How a sign-in runs: gh or glab on the node, or an app's device flow. */
const SIGN_IN_METHODS = [
  { value: 'cli', label: 'Device code' },
  { value: 'oauth', label: 'Device code with your own app (client ID)' },
];

/**
 * Polls a waiting sign-in until it ends.
 *
 * @param {any} session - The started session, or null
 * @param {(session: any) => void} update - Stores the latest state
 * @returns {void}
 */
const useFollow = (session, update) => {
  usePoll(
    async signal => {
      try {
        const next = await api.post(
          `/git/device/${encodeURIComponent(session.id)}/poll`,
          undefined,
          { signal }
        );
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
 * @param {{ session: any, onDone: () => void }} props - The session and the
 * close handler
 * @returns {Markup} The status
 */
const Waiting = ({ session, onDone }) => {
  const qr = useQrCode(
    session.state === 'waiting' ? session.verificationUri : null,
    signal =>
      api.get(`/git/device/${encodeURIComponent(session.id)}/qr?format=svg`, {
        signal,
      })
  );
  /** Cancels the sign-in and closes. */
  const cancel = async () => {
    try {
      await api.del(`/git/device/${encodeURIComponent(session.id)}`);
    } catch (error) {
      toastError(error);
    }

    onDone();
  };
  if (session.state !== 'waiting') {
    return html`<p>
        ${session.state === 'done' ? 'Signed in. The account is saved.' : `${session.state}: ${session.detail ?? ''}`}
      </p>
      <${FormActions}>
        <button type="button" class="primary" onClick=${onDone}>Done</button>
      <//>`;
  }

  const link = safeHref(session.verificationUri ?? '');

  return html`<p>
      Open
      ${
        link
          ? html`<a href=${link} target="_blank" rel="noopener noreferrer"
              >${session.verificationUri}</a
            >`
          : html`<code>${session.verificationUri}</code>`
      }${qr ? ', or scan its QR code with a phone' : ''}:
    </p>
    ${qr ? html`<${QrCode} svg=${qr} alt=${SIGN_IN_QR_ALT} />` : null}
    <p>Then enter this code:</p>
    <${DeviceCode} code=${session.userCode} />
    <p class="muted small">Waiting for the host to confirm…</p>
    <${FormActions}>
      <button type="button" onClick=${cancel}>Cancel</button>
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
 * @param {{ session: any, onDone: () => void }} props - The started session
 * and the close handler
 * @returns {Markup} The status
 */
export const DeviceProgress = ({ session, onDone }) => {
  const [current, setCurrent] = useState(session);
  useFollow(current, setCurrent);

  return html`<${Waiting} session=${current} onDone=${onDone} />`;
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
            options=${SIGN_IN_METHODS}
          />`
    }
    <p class="small">${SIGN_IN_HINTS[draft.method]}</p>
    <${TextField}
      label="Label"
      value=${draft.label}
      onInput=${set('label')}
      required=${true}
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
  const [draft, set] = useDraft(initialDraft(account));
  const [session, setSession] = useState(/** @type {any} */ (null));
  const submit = useSubmit(async () => {
    const started = await api.post(
      '/git/device',
      startBody(draft, account?.apiUrl)
    );
    setSession(started);
  });
  if (session) {
    return html`<${DeviceProgress} session=${session} onDone=${onDone} />`;
  }

  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    <${DeviceFields} draft=${draft} set=${set} again=${Boolean(account)} />
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <button type="button" onClick=${onDone}>Cancel</button>
      <${GitLoginTool} method=${draft.method} hostType=${draft.hostType}
        ><${SubmitButton} busy=${submit.busy} disabled=${!ready(draft)}
          >Get a code<//
        ><//
      >
    <//>
  </form>`;
};
