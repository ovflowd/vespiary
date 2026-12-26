import { useEffect, useRef } from 'preact/hooks';

import { api } from '../../../lib/api.mjs';
import { LOGIN_POLL_MS } from '../../../lib/constants.mjs';
import { loginEnded } from '../../../lib/login.mjs';
import { usePoll } from '../../../lib/use-poll.mjs';

/**
 * Cancels a sign-in nobody follows any more; one that already ended is fine.
 * `keepalive` lets the request finish when the page itself goes away.
 *
 * @param {{ id: string }} session - The sign-in
 * @returns {Promise<void>}
 */
export const cancelLogin = async session => {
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
 * Follows a sign-in until it ends, and cancels it when the dialog, or the
 * whole page, goes away first, so no CLI waits on a node for nobody.
 *
 * @param {any} session - The sign-in, or null before it starts
 * @param {(session: any) => void} update - Takes each new state
 * @param {(error: Error) => void} fail - Takes a polling error
 * @returns {void}
 */
export const useFollow = (session, update, fail) => {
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
