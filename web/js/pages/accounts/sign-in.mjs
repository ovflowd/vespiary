import { useEffect, useRef, useState } from 'preact/hooks';

import { CopyValue } from '../../components/buttons.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import {
  FormActions,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import {
  DeviceCode,
  QrCode,
  SIGN_IN_QR_ALT,
  useQrCode,
} from '../../components/qr-code.mjs';
import {
  Badge,
  ErrorNotice,
  FormError,
  Loading,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { LOGIN_POLL_MS } from '../../lib/constants.mjs';
import { usePoll, useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { loginEnded, loginStatus } from '../../lib/login.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Cancels a sign-in nobody follows any more; one that already ended is fine.
 * `keepalive` lets the request finish when the page itself goes away.
 *
 * @param {{ id: string }} session - The sign-in
 * @returns {Promise<void>}
 */
const cancelLogin = async session => {
  try {
    await api.del(`/login-sessions/${encodeURIComponent(session.id)}`, {
      keepalive: true,
    });
  } catch {
    // It ended or expired on its own meanwhile.
  }
};

/**
 * Whether a polling error means the sign-in is gone for good: the node no
 * longer knows it (it ended long ago, or the daemon restarted), or this tab
 * is signed out.
 *
 * @param {unknown} error - The error
 * @returns {boolean} True when polling again cannot help
 */
export const isGone = error => {
  const status = /** @type {{ status?: number }} */ (error)?.status;

  return status === 404 || status === 401;
};

/**
 * Whether a start failed because the account's sign-in is already running.
 * Only that one can be stopped from the dialog, not the node's limit.
 *
 * @param {unknown} error - The start's error
 * @returns {boolean} True for the account's own conflict
 */
export const isRunningConflict = error => {
  const { status, message } = /** @type {any} */ (error ?? {});

  return status === 409 && /already running/.test(message ?? '');
};

/**
 * Follows a sign-in until it ends, and cancels it when the dialog, or the
 * whole page, goes away first, so no CLI waits on a node for nobody.
 *
 * @param {any} session - The sign-in, or null before it starts
 * @param {(session: any) => void} update - Takes each new state
 * @param {(error: Error) => void} fail - Takes a polling error
 * @returns {void}
 */
const useFollow = (session, update, fail) => {
  const id = session?.id ?? null;
  const ended = loginEnded(session);
  const live = useRef(session);
  live.current = session;

  usePoll(
    async signal => {
      try {
        const next = await api.get(
          `/login-sessions/${encodeURIComponent(/** @type {string} */ (id))}`,
          { signal }
        );
        update(next);
      } catch (error) {
        if (signal.aborted) {
          return false;
        }

        const gone = isGone(error);
        if (gone) {
          update({
            ...live.current,
            state: 'failed',
            url: null,
            userCode: null,
            detail: 'This sign-in is gone from the node. Start again.',
          });
        }

        fail(/** @type {Error} */ (error));

        return !gone;
      }

      return true;
    },
    id && !ended ? LOGIN_POLL_MS : null,
    [id]
  );

  useEffect(() => {
    /** Cancels the running sign-in when the tab closes or reloads. */
    const leave = () => {
      const current = live.current;
      if (current?.id === id && !loginEnded(current)) {
        void cancelLogin(current);
      }
    };
    window.addEventListener('pagehide', leave);

    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [id]);
};

/**
 * Offers to stop the account's running sign-in after a start met one: one
 * whose CLI or tab is gone would otherwise hold the account until it times
 * out.
 *
 * @param {{ accountId: string, onStopped: () => void }} props - The account
 * and what to do once it is stopped
 * @returns {Markup} The button
 */
const StopRunning = ({ accountId, onStopped }) => {
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** Stops the sign-in, then lets the dialog start again. */
  const stop = async () => {
    try {
      await api.del(`/accounts/${encodeURIComponent(accountId)}/login`);
      onStopped();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<div class="stack">
    <${FormError} message=${error} />
    <${FormActions}>
      <button type="button" onClick=${stop}>
        <${Icon} name="stop" />Stop the running sign-in
      </button>
    <//>
  </div>`;
};

/**
 * The link to open, and the device code when the flow has one, each with a
 * copy button, and the link's QR code once the daemon drew it, for a phone.
 * The link opens in a new tab without a referrer.
 *
 * @param {{ session: any, qr?: string | null }} props - The waiting sign-in,
 * and its link's QR code as SVG
 * @returns {Markup} The steps
 */
export const LoginSteps = ({ session, qr }) =>
  html`<div class="stack">
    <p>
      Open this link in a browser on any
      device${qr ? ', or scan its QR code with a phone' : ''}:
    </p>
    <${CopyValue} value=${session.url} label="Copy link" link=${true} />
    ${qr ? html`<${QrCode} svg=${qr} alt=${SIGN_IN_QR_ALT} />` : null}
    ${
      session.userCode
        ? html`<p>Then enter this code:</p>
            <${DeviceCode} code=${session.userCode} />`
        : null
    }
  </div>`;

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
 * A guided sign-in's steps, with its link's QR code once the daemon drew it
 * from the sign-in's own route.
 *
 * @param {{ session: any }} props - The waiting sign-in
 * @returns {Markup} The steps
 */
const SessionSteps = ({ session }) => {
  const qr = useQrCode(session.url, signal =>
    api.get(`/login-sessions/${encodeURIComponent(session.id)}/qr?format=svg`, {
      signal,
    })
  );

  return html`<${LoginSteps} session=${session} qr=${qr} />`;
};

/**
 * Where a sign-in is: its status, then the steps for the person while it
 * waits for them.
 *
 * @param {{ session: any, update: (session: any) => void }} props - The
 * sign-in and its updater
 * @returns {Markup} The state
 */
export const LoginProgress = ({ session, update }) => {
  const status = loginStatus(session);
  const waiting =
    session.state === 'waiting_for_user' ||
    session.state === 'waiting_for_code';

  return html`<div class="stack" aria-live="polite">
    <p>
      <${Badge} tone=${status.tone}>${session.state.replaceAll('_', ' ')}<//>
      ${' '}${status.text}
    </p>
    ${waiting && session.url ? html`<${SessionSteps} session=${session} />` : null}
    ${
      session.state === 'waiting_for_code'
        ? html`<${PasteCode} session=${session} onSent=${update} />`
        : null
    }
    ${session.detail ? html`<p class="muted small">${session.detail}</p>` : null}
  </div>`;
};

/**
 * The method picker and the start button, with the hand-run command as a
 * fallback.
 *
 * @param {{ info: any, onStart: (method: string) => void, busy: boolean }}
 * props - GET /accounts/:id/login, the start handler and whether it runs
 * @returns {Markup} The form
 */
const StartForm = ({ info, onStart, busy }) => {
  /** @type {any[]} */
  const flows = info.flows ?? [];
  const [method, setMethod] = useState(flows[0]?.method ?? '');
  const options = flows.map(flow => ({
    value: flow.method,
    label: flow.label,
  }));

  return html`<div class="stack">
    ${
      flows.length > 1
        ? html`<${SelectField}
            label="How to sign in"
            value=${method}
            onChange=${setMethod}
            options=${options}
          />`
        : null
    }
    ${
      flows.length === 0
        ? html`<p>
            ${info.unguided ?? 'This provider has no guided sign-in.'}
          </p>`
        : html`<p>
            The node runs the provider's sign-in and gives you a link to open on
            any device. Nothing opens on the server.
          </p>`
    }
    <${Disclosure}
      icon="terminal"
      label="Run the login command by hand instead"
      command=${info.command}
    />
    ${
      flows.length > 0
        ? html`<${FormActions}>
            <button
              type="button"
              class="primary"
              disabled=${busy}
              onClick=${() => onStart(method)}
            >
              <${Icon} name="login" />Start sign-in
            </button>
          <//>`
        : null
    }
  </div>`;
};

/**
 * Signs an account in from the dashboard: picks a method, starts the
 * provider's login on the node, shows its link and code, takes a pasted code
 * and reports the outcome.
 *
 * @param {{ account: any, onClose: () => void, onDone?: () => void }} props
 * - The account, the close handler and what to do once it is signed in
 * @returns {Markup} The dialog body
 */
export const SignIn = ({ account, onClose, onDone }) => {
  const id = encodeURIComponent(account.id);
  const info = useResource(
    signal => api.get(`/accounts/${id}/login`, { signal }),
    [account.id]
  );
  const [session, setSession] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [busy, setBusy] = useState(false);
  /** @param {any} next - The sign-in's newest state */
  const update = next => {
    setSession(next);
    if (next.state === 'done') {
      onDone?.();
    }
  };
  useFollow(session, update, setError);
  /** @param {string} method - The method picked */
  const start = async method => {
    setBusy(true);
    setError(null);
    try {
      const started = await api.post(`/accounts/${id}/login`, { method });
      update(started);
    } catch (caught) {
      setError(/** @type {Error} */ (caught));
    } finally {
      setBusy(false);
    }
  };
  const ended = loginEnded(session);
  let body = html`<${Loading} />`;
  if (session) {
    body = html`<${LoginProgress} session=${session} update=${update} />`;
  } else if (info.data) {
    body = html`<${LoginTool} id=${account.provider}
      ><${StartForm} info=${info.data} onStart=${start} busy=${busy}
    /><//>`;
  }

  const running = !session && isRunningConflict(error);

  return html`<div class="stack">
    <${ErrorNotice} error=${info.error ?? error} retry=${info.reload} />
    ${
      running
        ? html`<${StopRunning}
            accountId=${account.id}
            onStopped=${() => setError(null)}
          />`
        : null
    }
    ${info.loading && !session ? null : body}
    <${FormActions}>
      ${ended && session.state !== 'done' ? html`<button type="button" onClick=${() => setSession(null)}><${Icon} name="refresh" />Try again</button>` : null}
      <button type="button" class=${ended ? 'primary' : ''} onClick=${onClose}>
        ${session && !ended ? 'Cancel' : 'Close'}
      </button>
    <//>
  </div>`;
};
