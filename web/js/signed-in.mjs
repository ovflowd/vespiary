import { useEffect } from 'preact/hooks';

import { DraftTitle } from './components/draft-status.mjs';
import { Shell } from './components/layout.mjs';
import { UpgradeNotes } from './components/release-history.mjs';
import { STATUS_POLL_MS } from './lib/constants.mjs';
import { DraftScope } from './lib/draft-scope.mjs';
import { html } from './lib/html.mjs';
import { connection, connectLive, disconnectLive } from './lib/live.mjs';
import { checkPush, stoppedMessage, stuckMessage } from './lib/push.mjs';
import { MergeContext, useMergeResource } from './lib/queue-resource.mjs';
import { isInNoGroup } from './lib/rights.mjs';
import { location } from './lib/router.mjs';
import { authState, refreshAuth } from './lib/session.mjs';
import { stopStatus, trackStatus } from './lib/status.mjs';
import { toast } from './lib/toast.mjs';
import { TunnelContext, useTunnel } from './lib/tunnel.mjs';
import { resolve } from './routes.mjs';

/** @import { Markup } from './types.d.ts' */

/**
 * Re-checks the session, e.g. when the live stream drops or a request comes
 * back unauthenticated.
 *
 * @returns {void}
 */
export const recheckSession = () => {
  void refreshAuth();
};

/**
 * The dashboard of a signed-in user: live events, status, the shell and the
 * routed page.
 *
 * @returns {Markup} The shell
 */
export const SignedIn = () => {
  const tunnel = useTunnel();
  const merges = useMergeResource();
  const person = authState.value?.user?.person?.id;
  useEffect(() => {
    void (async () => {
      const state = await checkPush(Boolean(person) && !isInNoGroup());
      if (state === 'stopped') {
        toast(stoppedMessage);
      } else if (state === 'stuck') {
        toast(stuckMessage, 'danger');
      }
    })();
  }, [person]);
  useEffect(() => {
    // The socket would be refused every time. Only ask whether that changed.
    if (isInNoGroup()) {
      connection.value = 'offline';
      const timer = setInterval(recheckSession, STATUS_POLL_MS);

      return () => clearInterval(timer);
    }

    connectLive({ dropped: recheckSession });
    trackStatus();

    return () => {
      disconnectLive();
      stopStatus();
    };
  }, []);
  const { title, view } = resolve(location.value.path);
  const name = authState.value?.instance.name;
  return html`<${TunnelContext.Provider} value=${tunnel}
    ><${DraftScope} key=${authState.value?.user?.credentialId} name="dashboard"
      ><${DraftTitle}
        title=${`${title} · ${name && name !== 'vespiary' ? name : 'Vespiary'}`} />
      <${MergeContext.Provider} value=${merges}><${Shell}>${view}<//><//
      ><${UpgradeNotes} /><//
  ><//>`;
};
