import { ActionButton } from '../../components/buttons.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { ActionsCell } from '../../components/row-actions.mjs';
import {
  ACTIONS_COLUMN,
  Badge,
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { DASH } from '../../lib/format.mjs';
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
 * One session row, with a button that ends it.
 *
 * @param {{ session: any, onRevoke: (session: any) => Promise<void> }} props
 * - The session and the end action
 * @returns {Markup} The table row
 */
const SessionRow = ({ session, onRevoke }) =>
  html`<tr>
    <th data-label="Person and passkey" scope="row">
      ${session.person?.name ?? DASH}
      <div class="muted small">${session.person?.id}</div>
      <div class="muted small">${session.label ?? ''}</div>
      ${session.current ? html` <${Badge} tone="info" plain=${true}>this browser<//>` : null}
    </th>
    <td data-label="Browser" class="small">
      <div class="truncate" title=${session.userAgent}>
        ${session.userAgent ?? DASH}
      </div>
    </td>
    <td data-label="Address" class="small">${session.ip ?? DASH}</td>
    <td data-label="Last seen"><${Time} at=${session.lastSeenAt} /></td>
    <td data-label="Expires"><${Time} at=${session.expiresAt} /></td>
    <${ActionsCell} label="Actions">
      <${ActionButton} class="small" onClick=${() => onRevoke(session)}
        ><${Icon} name="logout" />${session.current ? 'Sign out' : 'End'}<//
      >
    <//>
  </tr>`;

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
  /** @type {any[]} */
  const list = sessions.data?.sessions ?? [];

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
      empty=${!sessions.error && list.length === 0}
      fallback=${html`<${Card}><${Empty} title="No open sessions">Signing in with a passkey opens one.<//><//>`}
    >
      <${DataTable}
        class="card flush table-wrap security-table sessions-table"
        caption="Sessions"
        columns=${['Person and passkey', 'Browser', 'Address', 'Last seen', 'Expires', ACTIONS_COLUMN]}
      >
        ${list.map(session => html`<${SessionRow} session=${session} onRevoke=${revoke} />`)}
      <//>
    <//>
  </div>`;
};
