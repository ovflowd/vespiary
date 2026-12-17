import { useEffect, useRef, useState } from 'preact/hooks';

import { CopyButton } from '../../components/buttons.mjs';
import { SelectField, TextField } from '../../components/fields.mjs';
import {
  Badge,
  ErrorNotice,
  FormError,
  Loading,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { LOGIN_POLL_MS } from '../../lib/constants.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { loginEnded, loginStatus } from '../../lib/login.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Cancels a sign-in nobody follows any more; one that already ended is fine.
 *
 * @param {{ id: string }} session - The sign-in
 * @returns {Promise<void>}
 */
const cancelLogin = async session => {
  try {
    await api.del(`/login-sessions/${encodeURIComponent(session.id)}`);
  } catch {
    // It ended or expired on its own meanwhile.
  }
};

/**
 * Follows a sign-in until it ends, and cancels it when the dialog goes away
 * first, so no CLI waits on a node for nobody.
 *
 * @param {any} session - The sign-in, or null before it starts
 * @param {(session: any) => void} update - Takes each new state
 * @param {(error: Error) => void} fail - Takes a polling error
 * @returns {void}
 */
const useFollow = (session, update, fail) => {
  const id = session?.id ?? null;
  const ended = loginEnded(session);

  useEffect(() => {
    if (!id || ended) {
      return undefined;
    }

    const timer = setInterval(async () => {
      try {
        const next = await api.get(`/login-sessions/${encodeURIComponent(id)}`);
        update(next);
      } catch (error) {
        fail(/** @type {Error} */ (error));
      }
    }, LOGIN_POLL_MS);

    return () => clearInterval(timer);
  }, [id, ended]);

  const live = useRef(session);
  live.current = session;

  useEffect(
    () => () => {
      const current = live.current;
      if (current?.id === id && !loginEnded(current)) {
        void cancelLogin(current);
      }
    },
    [id]
  );
};

/**
 * The link to open, and the device code when the flow has one, each with a
 * copy button. The link opens in a new tab without a referrer.
 *
 * @param {{ session: any }} props - The waiting sign-in
 * @returns {Markup} The steps
 */
export const LoginSteps = ({ session }) =>
  html`<div class="stack">
    <p>Open this link in a browser, on any device:</p>
    <div class="secret-once">
      <a
        class="mono"
        href=${session.url}
        target="_blank"
        rel="noopener noreferrer"
        >${session.url}</a
      ><${CopyButton} text=${session.url} label="Copy link" />
    </div>
    ${
      session.userCode
        ? html`<p>Then enter this code:</p>
            <div class="secret-once">
              <code>${session.userCode}</code
              ><${CopyButton} text=${session.userCode} label="Copy code" />
            </div>`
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
    <div class="actions">
      <button type="submit" class="primary" disabled=${!code.trim()}>
        Send code
      </button>
    </div>
  </form>`;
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
    ${waiting && session.url ? html`<${LoginSteps} session=${session} />` : null}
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
            The node runs the provider's own sign-in and shows you a link to
            open on any device. Nothing opens on the server.
          </p>`
    }
    <details>
      <summary class="small">Run the login command by hand instead</summary>
      <div class="secret-once">
        <code>${info.command}</code><${CopyButton} text=${info.command} />
      </div>
    </details>
    ${
      flows.length > 0
        ? html`<div class="actions">
            <button
              type="button"
              class="primary"
              disabled=${busy}
              onClick=${() => onStart(method)}
            >
              Start sign-in
            </button>
          </div>`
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
    body = html`<${StartForm}
      info=${info.data}
      onStart=${start}
      busy=${busy}
    />`;
  }

  return html`<div class="stack">
    <${ErrorNotice} error=${info.error ?? error} retry=${info.reload} />
    ${info.loading && !session ? null : body}
    <div class="actions">
      ${ended && session.state !== 'done' ? html`<button type="button" onClick=${() => setSession(null)}>Try again</button>` : null}
      <button type="button" class=${ended ? 'primary' : ''} onClick=${onClose}>
        ${session && !ended ? 'Cancel' : 'Close'}
      </button>
    </div>
  </div>`;
};
