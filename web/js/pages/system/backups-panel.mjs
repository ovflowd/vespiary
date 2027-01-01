import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Icon } from '../../components/icons.mjs';
import { useCursorList } from '../../components/paging.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { bytes } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { UploadDialog } from './backup-dialogs.mjs';
import { KeyDialog } from './backup-key-dialog.mjs';
import { BackupNotices } from './backup-notices.mjs';
import { RestoreDialog } from './backup-restore-dialog.mjs';
import { BackupsTable } from './backups-table.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { BackupStatus } from './backup-notices.mjs' */
/** @import { Backup } from './backups-table.mjs' */

/** How many backups one request brings. */
const PAGE = 50;

/**
 * @param {string | null} cursor - Where the page before ended
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<{ items: Backup[], next: string | null }>} A page of
 * backups, newest first
 */
const readPage = async (cursor, signal) => {
  const params = new URLSearchParams({ limit: String(PAGE) });

  if (cursor) {
    params.set('cursor', cursor);
  }

  const { backups, next } = await api.get(`/backups?${params}`, { signal });

  return { items: backups, next };
};

/**
 * The last backup, and the buttons for the key, an upload and a new backup.
 *
 * @param {{ status: BackupStatus | undefined, onKey: () => void,
 * onUpload: () => void, onMade: () => Promise<void> }} props - The status and
 * what the buttons do
 * @returns {Markup} The row
 */
const Toolbar = ({ status, onKey, onUpload, onMade }) => {
  /** Makes one backup, which can take long on a big database. */
  const make = async () => {
    const { backup } = await api.post('/backups');
    toast(`Backup made (${bytes(backup.size)}).`, 'ok');
    await onMade();
  };

  return html`<div class="row between">
    <p class="muted small">
      ${
        status &&
        (status.lastAt === null
          ? 'No backup made yet.'
          : html`Last backup <${Time} at=${status.lastAt} />.`)
      }
      ${' '}Backups are made only when you ask.
    </p>
    <div class="row control-row">
      <${CliCommands}
        commands=${['vespiary backup ~/vespiary-backup.vbak', 'vespiary backup-key show', { command: 'vespiary restore ~/vespiary-backup.vbak', note: 'On the server, with Vespiary stopped' }]}
      />
      ${
        status?.key &&
        html`<button type="button" aria-haspopup="dialog" onClick=${onKey}>
          <${Icon} name="key" />Key
        </button>`
      }
      <button type="button" aria-haspopup="dialog" onClick=${onUpload}>
        <${Icon} name="upload" />Upload
      </button>
      <${ActionButton} class="primary" onClick=${make}
        ><${Icon} name="plus" />Back up now<//
      >
    </div>
  </div>`;
};

/**
 * The status and the list, and how to load both again.
 *
 * @returns {{ status: BackupStatus | undefined, error: Error | null,
 * list: ReturnType<typeof useCursorList>, reload: () => Promise<void> }} Both
 */
const useBackups = () => {
  const status = useResource(
    signal => api.get('/backups/status', { signal }),
    []
  );
  const list = useCursorList('backups', readPage, []);

  /**
   * Loads both again.
   *
   * @returns {Promise<void>} Once both are loaded
   */
  const reload = async () => {
    await Promise.all([status.reload(), list.reload()]);
  };

  return {
    status: status.data,
    error: status.error ?? list.error,
    list,
    reload,
  };
};

/**
 * The backups of the database: make, keep safe, take away and put back.
 *
 * @returns {Markup} The panel
 */
export const BackupsPanel = () => {
  const { status, error, list, reload } = useBackups();
  const [dialog, setDialog] = useState(
    /** @type {null | 'key' | 'upload' | { backup: Backup, key?: string }} */ (
      null
    )
  );
  /**
   * Closes whichever dialog is open.
   *
   * @returns {void} Nothing
   */
  const close = () => setDialog(null);
  /**
   * @param {Backup} backup - What arrived, checked
   * @param {string} key - Its key, when one was typed
   * @returns {Promise<void>} Once it is listed and its restore offered
   */
  const uploaded = async (backup, key) => {
    toast('Uploaded and checked.', 'ok');
    const current = backup.keyId === status?.key?.id;
    setDialog({ backup: { ...backup, current }, key });
    await reload();
  };
  const empty = !list.loading && !error && list.items.length === 0;

  return html`<div class="stack">
    <${Toolbar}
      status=${status}
      onKey=${() => setDialog('key')}
      onUpload=${() => setDialog('upload')}
      onMade=${reload}
    />
    ${status && html`<${BackupNotices} status=${status} backups=${list.items} onKey=${() => setDialog('key')} />`}
    <${ErrorNotice} error=${error} retry=${reload} />
    ${
      empty
        ? html`<${Card}
            ><${Empty} title="No backups yet"
              >Choose “Back up now” to make the first one.<//
            ><//
          >`
        : html`<${BackupsTable}
            backups=${list.items}
            busy=${list.loading}
            paging=${list.paging}
            onRestore=${(/** @type {Backup} */ backup) => setDialog({ backup })}
          />`
    }
    ${dialog === 'key' && status?.key && html`<${KeyDialog} info=${status.key} onClose=${close} onChanged=${reload} />`}
    ${dialog === 'upload' && html`<${UploadDialog} onUploaded=${uploaded} onClose=${close} />`}
    ${typeof dialog === 'object' && dialog && html`<${RestoreDialog} backup=${dialog.backup} typedKey=${dialog.key} onClose=${close} />`}
  </div>`;
};
