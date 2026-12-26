import { useEffect, useState } from 'preact/hooks';

import { DeviceSignInLayout } from '../../../components/device-sign-in-layout.mjs';
import { FormActions } from '../../../components/fields/form-actions.mjs';
import { TextField } from '../../../components/fields/text-field.mjs';
import { useQrCode } from '../../../components/qr-code.mjs';
import { SignInResult } from '../../../components/sign-in-result.mjs';
import { FormError } from '../../../components/ui/form-error.mjs';
import { api } from '../../../lib/api.mjs';
import { providerLabel } from '../../../lib/format.mjs';
import { html } from '../../../lib/html.mjs';
import { subscribe } from '../../../lib/live.mjs';
import { loginEnded, loginStatus } from '../../../lib/login.mjs';
import { loginCommand, ManualCommand } from './start.mjs';

/** @import { Markup } from '../../../types.d.ts' */

/**
 * The field to paste the code the sign-in page shows.
 *
 * @param {{ session: any, onSent: (session: any) => void }} props - The
 * waiting sign-in and what to do with its next state
 * @returns {Markup} The form
 */
const PasteCode = ({ session, onSent }) => {
  const [code, setCode] = useState('');
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** @param {SubmitEvent} event - The form's submit */
  const submit = async event => {
    event.preventDefault();

    try {
      const next = await api.post(
        `/login-sessions/${encodeURIComponent(session.id)}/code`,
        {
          code: code.trim(),
        }
      );
      setCode('');
      onSent(next);
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<form class="form" onSubmit=${submit}>
    <${TextField}
      label="Code from the sign-in page"
      type="password"
      value=${code}
      onInput=${setCode}
      required=${true}
      mono=${true}
    />
    <${FormError} message=${error} />
    <${FormActions}>
      <button type="submit" class="primary" disabled=${!code.trim()}>
        Send code
      </button>
    <//>
  </form>`;
};

/**
 * @param {any} session - The current provider session
 * @returns {boolean} Whether the provider is waiting for the user
 */
const isWaiting = session =>
  session.state === 'waiting_for_user' || session.state === 'waiting_for_code';

/**
 * Whether an orchestrator starts on the account a dialog signs in, as the
 * node reports it.
 *
 * @param {string} accountId - The account
 * @returns {boolean} True while it starts
 */
const useStarting = accountId => {
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    const stop = subscribe('orchestrator.state', ({ data }) => {
      if (data?.accountId === accountId) {
        setStarting(data.state === 'starting');
      }
    });

    return () => {
      stop();
    };
  }, [accountId]);

  return starting;
};

/**
 * What a finished sign-in says.
 *
 * @param {{ provider?: string, label: string }} account - The account
 * @returns {string} The sentence
 */
const signedInAs = ({ provider, label }) =>
  provider
    ? `${providerLabel(provider)} is signed in as ${label}`
    : `Signed in as ${label}`;

/**
 * Where a sign-in is: its status with the steps for the person while it waits
 * for them, then how it ended.
 *
 * @param {{ session: any, update: (session: any) => void, account: { provider?: string, label: string }, next?: string | null, command?: string, qr?: string | null, onClose: () => void, onRetry: () => void }} props - The
 * sign-in and its updater, its account, what happens after it worked, and the
 * close and start-over handlers
 * @returns {Markup} The state
 */
export const LoginProgress = ({
  session,
  update,
  account,
  next,
  command,
  qr,
  onClose,
  onRetry,
}) => {
  if (loginEnded(session)) {
    return html`<${DeviceSignInLayout}
      ><${SignInResult}
        session=${session}
        done=${signedInAs(account)}
        next=${next}
        onClose=${onClose}
        onRetry=${onRetry}
    /><//>`;
  }

  const status = loginStatus(session);
  const waiting = isWaiting(session);
  const url = waiting ? session.url : null;

  return html`<${DeviceSignInLayout}
    status=${{ ...status, label: waiting ? 'waiting' : session.state }}
    url=${url}
    qr=${url ? qr : null}
    code=${url ? session.userCode : null}
  >
    ${
      session.state === 'waiting_for_code'
        ? html`<${PasteCode} session=${session} onSent=${update} />`
        : null
    }
    ${session.detail ? html`<p class="muted small">${session.detail}</p>` : null}
    ${waiting && command ? html`<${ManualCommand} command=${command} />` : null}
  <//>`;
};

/**
 * Loads the QR code only while the provider has a link to show.
 *
 * @param {{ session: any, update: (session: any) => void, info: any, account: any, onClose: () => void, onRetry: () => void }} props - The session, updater, login options, account and handlers
 * @returns {Markup} The live sign-in
 */
export const SessionProgress = ({ info, ...props }) => {
  const { session, account } = props;
  const starting = useStarting(account.id);
  const qr = useQrCode(isWaiting(session) ? session.url : null, signal =>
    api.get(`/login-sessions/${encodeURIComponent(session.id)}/qr?format=svg`, {
      signal,
    })
  );

  return html`<${LoginProgress}
    ...${props}
    next=${starting ? 'The orchestrator is starting.' : null}
    command=${loginCommand(info, session.method)}
    qr=${qr}
  />`;
};
