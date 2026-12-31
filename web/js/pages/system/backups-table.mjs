import { RowAction } from '../../components/row-actions.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ACTIONS_COLUMN, DataTable } from '../../components/ui/data-table.mjs';
import { api } from '../../lib/api.mjs';
import { downloadBlob } from '../../lib/download.mjs';
import { bytes, shortDateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Paging } from '../../components/paging.mjs' */
/** @import { Markup } from '../../types.d.ts' */
/**
 * @typedef {{ id: string, at: number, size: number, keyId: string,
 * version: string, current: boolean }} Backup
 */

/** A part of a database that could not be read, which no restore takes. */
const PIECE = /^before-restore-(wal|journal)-/;

/** What made a backup, as its id starts; the first match wins. */
const KINDS = [
  [PIECE, 'Piece of a damaged database'],
  [/^before-restore-/, 'Kept before a restore'],
  [/^before-move-/, 'Kept before a database move'],
  [/^undone-/, 'Kept when a move was undone'],
  [/^upload-/, 'Uploaded'],
  [/^backup-/, 'Backup'],
];

/**
 * @param {string} id - A backup's id
 * @returns {string} What made it
 */
export const kindOf = id =>
  String(
    KINDS.find(([start]) => /** @type {RegExp} */ (start).test(id))?.[1] ??
      'Backup'
  );

/**
 * Saves a kept backup, still encrypted, on this device.
 *
 * @param {Backup} backup - The backup
 * @returns {Promise<void>}
 */
const download = async ({ id, at }) => {
  const file = await api.get(`/backups/${encodeURIComponent(id)}/file`, {
    file: true,
  });
  const day = new Date(at).toISOString().slice(0, 10);

  downloadBlob(file.blob, file.name ?? `vespiary-${day}.vbak`);
};

/**
 * @param {{ backup: Backup, onRestore: (backup: Backup) => void }} props - One
 * backup, and what opens its restore
 * @returns {Markup} The row
 */
const BackupRow = ({ backup, onRestore }) => {
  const { id, at, size, version, current } = backup;
  const when = shortDateTime(at);

  return html`<tr>
    <th scope="row">${when}</th>
    <td class="small" data-label="Kind">
      ${kindOf(id)}${' '}
      ${!current && html`<${Badge} tone="warn" detail="Made with another key: restoring it asks for that key">Other key<//>`}
    </td>
    <td class="muted small nowrap" data-label="Size">${bytes(size)}</td>
    <td class="muted small" data-label="Version">${version}</td>
    <td class="actions-cell">
      <div class="row-actions control-row" data-size="small">
        <${RowAction}
          icon="download"
          label=${`Download the backup of ${when}`}
          title="Download"
          onClick=${() => download(backup)}
        />
        <${RowAction}
          icon="rerun"
          label=${`Restore the backup of ${when}`}
          title="Restore"
          opensDialog
          denied=${PIECE.test(id) ? 'Part of a damaged database: it cannot be restored.' : null}
          onClick=${() => onRestore(backup)}
        />
      </div>
    </td>
  </tr>`;
};

/**
 * The kept backups, newest first, older ones loaded as they are reached.
 *
 * @param {{ backups: Backup[], busy: boolean, paging: Paging,
 * onRestore: (backup: Backup) => void }} props - The loaded rows and what
 * loads more
 * @returns {Markup} The table
 */
export const BackupsTable = ({ backups, busy, paging, onRestore }) =>
  html`<${DataTable}
    card
    class="security-table backups-table"
    caption="Backups"
    busy=${busy}
    paging=${paging}
    columns=${['Made', 'Kind', 'Size', 'Version', ACTIONS_COLUMN]}
  >
    ${backups.map(backup => html`<${BackupRow} key=${backup.id} backup=${backup} onRestore=${onRestore} />`)}
  <//>`;
