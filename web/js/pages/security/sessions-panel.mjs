import { ActionButton } from '../../components/buttons.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { useRecords } from '../../components/pagination.mjs';
import { SessionsTable } from '../../components/sessions-table.mjs';
import { Skeleton } from '../../components/skeleton.mjs';
import { Card, Empty, ErrorNotice, Loaded } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { refreshAuth } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';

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

  await api.post('/auth/sessions/revoke-all', {});
  await refreshAuth();
};

/**
 * The open dashboard sessions; end any, or all.
 *
 * @returns {Markup} The panel
 */
export const SessionsPanel = () => {
  const sessions = useResource(
    signal => api.get('/auth/sessions', { signal }),
    []
  );
  const credentials = useResource(
    signal => api.get('/auth/passkeys', { signal }),
    []
  );
  /** @type {any[]} */
  const list = sessions.data?.sessions ?? [];
  const { items, anchor, footer } = useRecords(list, '', sessions.loading);

  /** @param {any} session - The session to end */
  const revoke = async session => {
    await api.del(`/auth/sessions/${encodeURIComponent(session.id)}`);
    toast('Session ended.', 'ok');

    if (session.current) {
      await refreshAuth();
    } else {
      await sessions.reload();
    }
  };

  return html`<div class="stack">
    <div class="row end">
      <${CliCommands}
        commands=${['vespiary auth sessions', 'vespiary auth logout-all']}
      />
      <${ActionButton} class="danger" onClick=${revokeAllSessions}
        ><${Icon} name="logout" />Sign out everywhere<//
      >
    </div>
    <${ErrorNotice} error=${sessions.error} retry=${sessions.reload} />
    <${Loaded}
      loading=${sessions.loading}
      skeleton=${html`<${Skeleton} />`}
      empty=${!sessions.error && list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No open sessions">Signing in with a passkey opens one.<//><//>`}
    >
      ${anchor}<${SessionsTable}
        sessions=${items}
        passkeys=${credentials.data?.passkeys ?? []}
        onRevoke=${revoke}
      />${footer}
    <//>
  </div>`;
};
