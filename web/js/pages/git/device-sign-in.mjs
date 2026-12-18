import { useState } from 'preact/hooks';

import { CopyValue, SubmitButton } from '../../components/buttons.mjs';
import {
  CheckField,
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import {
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
        ${session.state === 'done' ? 'Signed in: the account is saved.' : `${session.state}: ${session.detail ?? ''}`}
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
    <${CopyValue} value=${session.userCode} label="Copy code" />
    <p class="muted small">Waiting for the host to confirm…</p>
    <${FormActions}>
      <button type="button" onClick=${cancel}>Cancel</button>
    <//>`;
};

/**
 * The fields of a device sign-in.
 *
 * @param {{ draft: DeviceDraft, set: (key: keyof DeviceDraft) => (value: any) => void }}
 * props - The form and its setter factory
 * @returns {Markup} The fields
 */
const DeviceFields = ({ draft, set }) =>
  html`<p class="small">
      Uses the client id of a GitHub App or OAuth app you registered with device
      flow enabled (GitLab 17.3 or later: an OAuth application). GitHub App
      tokens expire after eight hours.
    </p>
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
    <${TextField}
      label="Client id"
      value=${draft.clientId}
      onInput=${set('clientId')}
      required=${true}
      mono=${true}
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
 * @property {string} clientId - The app's client id
 * @property {boolean} isDefault - The host's default
 */

/**
 * Signs an account in with the OAuth device flow: Vespiary shows a code, the
 * person enters it at the host, and the token is stored without anyone
 * pasting it. Given an account, it signs that one in again; the account keeps
 * the client secret it has.
 *
 * @param {{ account?: any, onDone: () => void }} props - The account to sign
 * in again, if any, and what is called when finished
 * @returns {Markup} The form, then the code
 */
export const DeviceSignIn = ({ account, onDone }) => {
  const [draft, set] = useDraft(
    /** @type {DeviceDraft} */ ({
      label: account?.label ?? '',
      host: account?.host ?? 'github.com',
      hostType: account?.hostType ?? 'github',
      clientId: account?.clientId ?? '',
      isDefault: account?.isDefault ?? true,
    })
  );
  const [session, setSession] = useState(/** @type {any} */ (null));
  useFollow(session, setSession);
  const submit = useSubmit(async () => {
    const started = await api.post('/git/device', {
      label: draft.label.trim(),
      host: draft.host.trim(),
      hostType: draft.hostType,
      clientId: draft.clientId.trim(),
      ...(account?.apiUrl ? { apiUrl: account.apiUrl } : {}),
      isDefault: draft.isDefault,
    });
    setSession(started);
  });
  if (session) {
    return html`<${Waiting} session=${session} onDone=${onDone} />`;
  }

  return html`<form class="stack" onSubmit=${submit.onSubmit}>
    <${DeviceFields} draft=${draft} set=${set} />
    <${FormError} message=${submit.error} />
    <${FormActions}>
      <button type="button" onClick=${onDone}>Cancel</button>
      <${SubmitButton}
        busy=${submit.busy}
        disabled=${!draft.label.trim() || !draft.clientId.trim()}
        >Get a code<//
      >
    <//>
  </form>`;
};
