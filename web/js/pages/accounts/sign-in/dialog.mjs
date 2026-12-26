import { useState } from 'preact/hooks';

import { FormActions } from '../../../components/fields/form-actions.mjs';
import { Icon } from '../../../components/icons.mjs';
import { LoginTool } from '../../../components/login-tool.mjs';
import { SkeletonCard } from '../../../components/skeleton.mjs';
import { ErrorNotice } from '../../../components/ui/error-notice.mjs';
import { FormError } from '../../../components/ui/form-error.mjs';
import { api } from '../../../lib/api.mjs';
import { html } from '../../../lib/html.mjs';
import { loginEnded } from '../../../lib/login.mjs';
import { useResource } from '../../../lib/use-resource.mjs';
import { useFollow } from './follow.mjs';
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
    setError(null);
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
  let body = html`<${SkeletonCard} shape="form" />`;
  if (session) {
    body = html`<${SessionProgress}
      ...${{ session, update, account, onClose, info: info.data }}
      onRetry=${() => setSession(null)}
    />`;
  } else if (info.data) {
    body = html`<${LoginTool} id=${account.provider}
      ><${StartForm} info=${info.data} onStart=${start} busy=${busy}
    /><//>`;
  }

  const running = !session && isRunningConflict(error);

  return html`<div class="stack device-dialog">
    <${ErrorNotice} error=${info.error ?? error} retry=${info.reload} />
    ${
      running
        ? html`<${StopRunning}
            accountId=${account.id}
            onStopped=${() => setError(null)}
          />`
        : null
    }
    ${info.error && !session ? null : body}
    ${loginEnded(session) ? null : html`<${FormActions}><button type="button" onClick=${onClose}>${session ? 'Cancel' : 'Close'}</button><//>`}
  </div>`;
};
