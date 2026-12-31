import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { FormActions } from '../../../components/fields/form-actions.mjs';
import { Icon } from '../../../components/icons.mjs';
import { LoginTool } from '../../../components/login-tool.mjs';
import { InlineCode } from '../../../components/markdown.mjs';
import { SkeletonCard } from '../../../components/skeleton.mjs';
import { ErrorNotice } from '../../../components/ui/error-notice.mjs';
import { FormError } from '../../../components/ui/form-error.mjs';
import { api } from '../../../lib/api.mjs';
import { html } from '../../../lib/html.mjs';
import { loginEnded } from '../../../lib/login.mjs';
import { useResource } from '../../../lib/use-resource.mjs';
import { cancelLogin, useFollow } from './follow.mjs';
import { SessionProgress } from './progress.mjs';
import { StartForm } from './start.mjs';

/** @import { Markup } from '../../../types.d.ts' */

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
