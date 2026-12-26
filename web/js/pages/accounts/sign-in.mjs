import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { DeviceSignInLayout } from '../../components/device-sign-in-layout.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { LoginTool } from '../../components/login-tool.mjs';
import { InlineCode } from '../../components/markdown.mjs';
import { useQrCode } from '../../components/qr-code.mjs';
import { SignInResult } from '../../components/sign-in-result.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { LOGIN_POLL_MS } from '../../lib/constants.mjs';
import { providerLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { subscribe } from '../../lib/live.mjs';
import { loginEnded, loginStatus } from '../../lib/login.mjs';
import { usePoll } from '../../lib/use-poll.mjs';
import { useResource } from '../../lib/use-resource.mjs';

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

        if (isGone(error)) {
          update({
            ...live.current,
            state: 'failed',
            url: null,
            userCode: null,
            detail: 'The node no longer knows this sign-in.',
          });

          return false;
        }

        fail(/** @type {Error} */ (error));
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
 * Starts sign-ins. One whose answer comes after the dialog closed is stopped
 * right away: nobody follows it, and only the answer has its id.
 *
 * @param {string} accountId - The account
 * @param {{ id: string } | undefined} node - The other node it signs in on
 * @param {(session: any) => void} update - Takes the sign-in
 * @param {(error: Error | null) => void} fail - Takes a start's error, null
 * for a new try
 * @returns {{ busy: boolean, start: (method: string) => Promise<void> }}
 * Whether a start runs, and what starts one with a method
 */
const useStart = (accountId, node, update, fail) => {
  const [busy, setBusy] = useState(false);
  const closed = useRef(false);
  // A plain effect's cleanup runs only after the next paint.
  useLayoutEffect(
    () => () => {
      closed.current = true;
    },
    []
  );
  /** @param {string} method - The method picked */
  const start = async method => {
    setBusy(true);
    fail(null);
    try {
      const started = await api.post(
        `/accounts/${encodeURIComponent(accountId)}/login`,
        { method, node: node?.id }
      );
      if (closed.current) {
        void cancelLogin(started);
      } else {
        update(started);
      }
    } catch (caught) {
      fail(/** @type {Error} */ (caught));
    } finally {
      setBusy(false);
    }
  };

  return { busy, start };
};

/**
 * Offers to stop the account's running sign-in after a start met one: one
 * whose CLI or tab is gone would otherwise hold the account until it times
 * out.
 *
 * @param {{ accountId: string, node?: { id: string }, onStopped: () => void }}
 * props - The account, the other node the sign-in runs on, and what to do once
 * it is stopped
 * @returns {Markup} The button
 */
const StopRunning = ({ accountId, node, onStopped }) => {
  const id = encodeURIComponent(accountId);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** Stops the sign-in, then lets the dialog start again. */
  const stop = async () => {
    try {
      await (node
        ? api.del(`/accounts/${id}/login?node=${encodeURIComponent(node.id)}`)
        : api.del(`/accounts/${id}/login`));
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
 * What went wrong, with any command in it as code, and the stop of a sign-in
 * that was already running.
 *
 * @param
 * {{ error: Error | null, starting: boolean, accountId: string, node?: { id: string }, onStopped: () => void }}
 * props - The error, whether a start met it, and what its stop needs
 * @returns {Markup} The notice and the button, or nothing without an error
 */
const Problem = ({ error, starting, ...stop }) =>
  html`<${FormError}
      message=${error && html`<${InlineCode} text=${error.message} />`}
    />
    ${starting && isRunningConflict(error) ? html`<${StopRunning} ...${stop} />` : null}`;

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
 * @param {{ flows?: { method: string, command?: string }[], command?: string } | undefined} info - Login instructions for the account
 * @param {string} method - Selected sign-in method
 * @returns {string | undefined} The matching command or the provider default
 */
const loginCommand = (info, method) =>
  info?.flows?.find(flow => flow.method === method)?.command ?? info?.command;

/**
 * Loads the QR code only while the provider has a link to show.
 *
 * @param {{ session: any, update: (session: any) => void, info: any, account: any, onClose: () => void, onRetry: () => void }} props - The session, updater, login options, account and handlers
 * @returns {Markup} The live sign-in
 */
const SessionProgress = ({ info, ...props }) => {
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

/**
 * The provider's alternative to guided sign-in.
 *
 * @param {{ command: string }} props - The login command
 * @returns {Markup} The disclosure
 */
const ManualCommand = ({ command }) =>
  html`<${Disclosure}
    icon="terminal"
    label="Run the login command by hand instead"
    command=${command}
  />`;

/**
 * The method picker and the start button, with the hand-run command as a
 * fallback on this node: it names the account's folder here.
 *
 * @param
 * {{ info: any, node?: { name: string }, onStart: (method: string) => void, busy: boolean }}
 * props - GET /accounts/:id/login, the other node it signs in on, the start
 * handler and whether it runs
 * @returns {Markup} The form
 */
const StartForm = ({ info, node, onStart, busy }) => {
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
            ${node?.name ?? 'The node'} runs the provider's sign-in and gives
            you a link to open on any device.
            ${node ? `The login stays on ${node.name}.` : 'Nothing opens on the server.'}
          </p>`
    }
    ${node ? null : html`<${ManualCommand} command=${loginCommand(info, method)} />`}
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
 * provider's login on this node or another, shows its link and code, takes a
 * pasted code and reports the outcome.
 *
 * @param
 * {{ account: any, node?: { id: string, name: string }, onClose: () => void, onDone?: () => void }}
 * props - The account, the other node to sign it in on, the close handler and
 * what to do once it is signed in
 * @returns {Markup} The dialog body
 */
export const SignIn = ({ account, node, onClose, onDone }) => {
  const id = encodeURIComponent(account.id);
  const info = useResource(
    signal => api.get(`/accounts/${id}/login`, { signal }),
    [account.id]
  );
  const [session, setSession] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  /** @param {any} next - The sign-in's newest state */
  const update = next => {
    setSession(next);
    setError(null);
    if (next.state === 'done') {
      onDone?.();
    }
  };
  useFollow(session, update, setError);
  const { busy, start } = useStart(account.id, node, update, setError);
  let body = html`<${SkeletonCard} shape="form" />`;
  if (session) {
    body = html`<${SessionProgress}
      ...${{ session, update, account, onClose }}
      info=${node ? undefined : info.data}
      onRetry=${() => setSession(null)}
    />`;
  } else if (info.data) {
    const form = html`<${StartForm}
      ...${{ info: info.data, node, onStart: start, busy }}
    />`;
    // Which CLIs are installed is only known of this node.
    body = node ? form : html`<${LoginTool} id=${account.provider}>${form}<//>`;
  }

  return html`<div class="stack device-dialog">
    <${ErrorNotice} error=${info.error} retry=${info.reload} />
    <${Problem}
      ...${{ error, node, accountId: account.id, starting: !session }}
      onStopped=${() => setError(null)}
    />
    ${info.error && !session ? null : body}
    ${loginEnded(session) ? null : html`<${FormActions}><button type="button" onClick=${onClose}>${session ? 'Cancel' : 'Close'}</button><//>`}
  </div>`;
};
