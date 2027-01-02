import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import {
  ACTIONS_COLUMN,
  SELECT_COLUMN,
} from '../../components/ui/data-table.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useListActions, testCommand } from '../../lib/list-actions.mjs';
import { kindLabel } from '../../lib/project-sources.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { integrationPath } from '../integrations/sections.mjs';
import { useDropSettings } from '../integrations/settings-form.mjs';
import { AddButton } from './add-button.mjs';
import { PinForm } from './pin-form.mjs';
import { RemoteForm } from './remote-form.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */

const COLUMNS = ['Name', 'Server', 'Host key', 'Projects', ACTIONS_COLUMN];

/**
 * A remote's pin state: the pinned fingerprint, or what Samba protects with.
 *
 * @param {{ remote: any }} props - The remote
 * @returns {Markup} The cell
 */
const PinCell = ({ remote }) => {
  if (remote.kind === 'smb') {
    return html`<${Badge}
      plain=${true}
      tone=${remote.protection === 'encrypt' ? 'ok' : 'warn'}
      >${remote.protection === 'encrypt' ? 'Encrypted' : 'Signed only'}<//
    >`;
  }

  return remote.hostKey
    ? html`<code class="small">${remote.hostKey.fingerprint}</code>`
    : html`<${Badge} tone="warn">Not pinned<//>`;
};

/**
 * Lists the remote's root with its credential and says how it went.
 *
 * @param {any} remote - The remote
 * @returns {Promise<void>}
 */
const testRemote = async remote => {
  const outcome = await testConnection(remote.id);

  toast(
    outcome.ok
      ? `${remote.name} works: ${outcome.entries} entries in its root.`
      : `${remote.name} failed: ${outcome.error}`,
    outcome.ok ? 'ok' : 'danger'
  );
};

/**
 * Removes a remote after a typed confirmation.
 *
 * @param {any} remote - The remote
 * @returns {Promise<boolean>} False when the user backed out
 */
const removeRemote = async remote => {
  const ok = await confirmAction({
    title: `Remove ${remote.name}?`,
    body: 'This removes the remote and deletes its stored credential. Remove the projects that use it first.',
    confirmLabel: 'Remove remote',
    danger: true,
    typed: remote.name,
  });

  if (ok) {
    await api.del(`/sources/remotes/${encodeURIComponent(remote.id)}`);
    toast(`${remote.name} removed.`, 'ok');
  }

  return ok;
};

/**
 * The Pin button of an SSH remote and its dialog.
 *
 * @param {{ remote: any, iconOnly?:boolean,reload: () => Promise<void> }} props - The remote and
 * how to refresh the list
 * @returns {Markup} The button and dialog
 */
export const PinAction = ({ remote, reload, iconOnly }) => {
  const [pinning, setPinning] = useState(false);

  const label = `Pin the host key of ${remote.name}`;
  return html`${
      iconOnly
        ? html`<${RowAction}
            label=${label}
            title="Pin host key"
            icon="pin"
            opensDialog
            onClick=${() => setPinning(true)}
          />`
        : html`<button
            type="button"
            class="small"
            aria-label=${label}
            onClick=${() => setPinning(true)}
          >
            Pin
          </button>`
    }
    <${Modal}
      open=${pinning}
      title=${`Pin the host key of ${remote.name}`}
      onClose=${() => setPinning(false)}
    >
      ${
        pinning
          ? html`<${PinForm}
              remote=${remote}
              onDone=${() => {
                setPinning(false);
                void reload();
              }}
              onCancel=${() => setPinning(false)}
            />`
          : null
      }
    <//>`;
};

/**
 * An owner's actions on a file remote: pinning its host key, testing and
 * removing it.
 *
 * @param {{ remote: any, check?:Markup,reload: () => Promise<void> }} props - The remote,
 * and a reload
 * @returns {Markup} The buttons
 */
const RemoteActions = ({ remote, reload }) => {
  const dropSettings = useDropSettings();
  /** Removes the remote, unless the user backs out. */
  const remove = async () => {
    const removed = await removeRemote(remote);
    if (removed) {
      dropSettings(remote.id);
      await reload();
    }
  };

  return html`<div class="row-actions control-row" data-size="small">
    ${remote.kind === 'smb' ? null : html`<${PinAction} iconOnly remote=${remote} reload=${reload} />`}
    <${ActionButton}
      class="small icon ghost"
      label=${`Test ${remote.name}`}
      onClick=${() => testRemote(remote)}
      ><${Icon} name="check"
    /><//>
    <${ActionButton}
      class="small icon danger"
      label=${`Remove ${remote.name}`}
      onClick=${remove}
      ><${Icon} name="trash"
    /><//>
  </div>`;
};

/**
 * One remote in the table.
 *
 * @param {{ remote: any, active:boolean,check?:Markup,reload: () => Promise<void> }} props - The remote and
 * how to refresh the list
 * @returns {Markup} The row
 */
const RemoteRow = ({ remote, active, check, reload }) =>
  html`<tr>
    ${active && html`<td class="select-cell">${check}</td>`}
    <th scope="row">
      ${isAdmin() ? html`<a href=${href(integrationPath({ group: 'file', ref: remote.id }))}>${remote.name}</a>` : remote.name}
      <div class="muted small">${kindLabel(remote.kind)}</div>
    </th>
    <td class="small" data-label="Server">
      <code
        >${remote.user}@${remote.host}${remote.port ? `:${remote.port}` : ''}${remote.share ? `/${remote.share}` : ''}</code
      >
      <div class="muted">root ${remote.root}</div>
    </td>
    <td data-label="Host key"><${PinCell} remote=${remote} /></td>
    <td class="small" data-label="Projects">
      ${remote.usedBy.length ? remote.usedBy.join(', ') : html`<span class="muted">None</span>`}
    </td>
    <td class="actions-cell">
      ${isAdmin() ? html`<${RemoteActions} remote=${remote} reload=${reload} />` : null}
    </td>
  </tr>`;

/**
 * The file remotes, kept fresh.
 *
 * @returns {Resource<any>} GET /sources/remotes
 */
export const useRemotes = () =>
  useResource(signal => api.get('/sources/remotes', { signal }), [], {
    events: ['source.updated'],
  });

/**
 * SFTP servers, SCP servers and Samba shares file projects come from.
 *
 * @returns {Markup} The panel
 */
export const RemotesPanel = () => {
  const remotes = useRemotes();
  const [adding, setAdding] = useState(false);
  /** @type {any[]} */
  const list = remotes.data?.remotes ?? [];
  const bulk = useListActions(list, [testCommand(testConnection)]);

  return html`<div class="stack">
    <${SectionHeader}
      description="SFTP servers, SCP servers and Samba shares to import folders from."
    >
      <${CliCommands} commands=${['vespiary projects sources ls']} />
      <${AddButton} label="Add remote" onClick=${() => setAdding(true)} />
    <//>
    <${ErrorNotice} error=${remotes.error} retry=${remotes.reload} />
    <${Loaded}
      empty=${!remotes.loading && list.length === 0}
      fallback=${html`<${Card}
        ><${Empty} title="No file remotes yet"
          >Add an SFTP server, SCP server or Samba share to import folders from
          it. Jobs work on a snapshot, and changes are written back only after
          approval.<//
        ><//
      >`}
    >
      ${bulk.bar}<${RowCards}
        busy=${remotes.loading}
        detail=${true}
        card=${true}
        caption="File remotes"
        columns=${[bulk.active ? SELECT_COLUMN : null, ...COLUMNS]}
      >
        ${list.map(remote => html`<${RemoteRow} active=${bulk.active} check=${bulk.check(remote)} remote=${remote} reload=${remotes.reload} />`)}
      <//>
    <//>
    <${Modal}
      open=${adding}
      title="Add a file remote"
      onClose=${() => setAdding(false)}
      wide=${true}
    >
      ${
        adding
          ? html`<${RemoteForm}
              onDone=${() => {
                setAdding(false);
                void remotes.reload();
              }}
              onCancel=${() => setAdding(false)}
            />`
          : null
      }
    <//>
  </div>`;
};

/** @param {string} id - Remote
 * @returns {Promise<any>} Root listing outcome */
const testConnection = id =>
  api.post(`/sources/remotes/${encodeURIComponent(id)}/test`, {});
