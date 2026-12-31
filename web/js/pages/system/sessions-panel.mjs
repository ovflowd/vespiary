import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { SessionsTable } from '../../components/sessions-table.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { stopPushOrWarn } from '../../lib/push.mjs';
import { endSession } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { useRecords } from '../../lib/use-pagination.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Ends every dashboard session after a confirmation, this one included.
 *
 * @returns {Promise<void>}
 */
const revokeAllSessions = async () => {
  const ok = await confirmAction({
    title: 'Sign out everywhere?',
    body: 'Every dashboard session ends, including this one. API tokens are not affected.',
    confirmLabel: 'Sign out everywhere',
    danger: true,
  });
  if (!ok) {
    return;
  }

  await stopPushOrWarn();
  await api.post('/auth/sessions/revoke-all', {});
  await endSession();
};

/**
 * The open dashboard sessions; end any, or all.
 *
 * @param {{personId?:string}} [props] - Limit the profile to its own sessions
 * @returns {Markup} The panel
 */
export const SessionsPanel = ({ personId } = {}) => {
  const sessions = useResource(
    signal => api.get('/auth/sessions', { signal }),
    [],
    { events: ['changed.person', 'changed.auth'], intervalMs: 60_000 }
  );
  const credentials = useResource(
    signal => api.get('/auth/passkeys', { signal }),
    [],
    { events: ['changed.person', 'changed.auth'], intervalMs: 60_000 }
  );
  /** @type {any[]} */
  const list = (sessions.data?.sessions ?? []).filter(
    (/** @type {any} */ session) => !personId || session.person?.id === personId
  );
  const { items, anchor, footer } = useRecords(list, '', sessions.loading);

  /** @param {any} session - The session to end */
  const revoke = async session => {
    if (session.current) {
      await stopPushOrWarn();
    }
    await api.del(`/auth/sessions/${encodeURIComponent(session.id)}`);
    toast('Session ended.', 'ok');

    if (session.current) {
      await endSession();
    } else {
      await sessions.reload();
    }
  };

  return html`<div class="stack">
    ${
      !personId &&
      html`<div class="row end">
        <${CliCommands}
          commands=${['vespiary auth sessions', 'vespiary auth logout-all']}
        />
        <${ActionButton} class="danger" onClick=${revokeAllSessions}
          ><${Icon} name="logout" />Sign out everywhere<//
        >
      </div>`
    }
    <${ErrorNotice} error=${sessions.error} retry=${sessions.reload} />
    <${Loaded}
      empty=${!sessions.loading && !sessions.error && list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No open sessions">Signing in with a passkey opens one.<//><//>`}
    >
      ${anchor}<${SessionsTable}
        busy=${sessions.loading}
        footer=${footer}
        sessions=${items}
        passkeys=${credentials.data?.passkeys ?? []}
        onRevoke=${revoke}
      />
    <//>
  </div>`;
};
