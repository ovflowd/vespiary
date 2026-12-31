import { Notice } from '../../components/notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { UserLink } from '../../components/user-link.mjs';
import { shortDateTime } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { RestoreReportDetails } from './backup-report.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { RestoreReport } from './backup-report.mjs' */
/** @import { Backup } from './backups-table.mjs' */
/**
 * @typedef {{ at: number, ok: boolean, id: string | null,
 * by: { actor: string, personId: string | null } | null,
 * error: string | null, report?: RestoreReport | null }} RestoreOutcome
 */
/**
 * @typedef {{ lastAt: number | null, failedAt: number | null,
 * key: { id: string, createdAt: number, shownAt: number | null } | null,
 * restore: RestoreOutcome | null }} BackupStatus
 */

/**
 * How the last restore asked for on this page ended.
 *
 * @param {{ restore: RestoreOutcome, backup?: Backup }} props - It, and
 * the backup it took, when that is listed
 * @returns {Markup} The notice
 */
const Restored = ({ restore: { at, ok, by, error, report }, backup }) => {
  if (!ok) {
    return html`<${Notice} tone="danger" title="The last restore failed">
      <p>
        <${Time} at=${at} />. Nothing was changed:${' '}
        <span class="break-word">${error}</span>
      </p>
    <//>`;
  }

  return html`<${Notice}
    tone=${report?.withoutCredential.length ? 'warn' : 'info'}
  >
    <p>
      The database was restored <${Time} at=${at} />${
        by &&
        html`${' '}by <${UserLink} actor=${by.actor} personId=${by.personId} />`
      }${backup && `, from the backup of ${shortDateTime(backup.at)}`}.
    </p>
    ${report && html`<${RestoreReportDetails} report=${report} />`}
  <//>`;
};

/**
 * What needs a look before the list: a failed backup, a key that nobody saved
 * and how the last restore ended.
 *
 * @param {{ status: BackupStatus, backups: Backup[], onKey: () => void }}
 * props - The status, the listed backups and what opens the key
 * @returns {Markup} The notices
 */
export const BackupNotices = ({ status, backups, onKey }) => {
  const { failedAt, key, restore } = status;
  const taken = restore && backups.find(item => item.id === restore.id);

  return html`${
    failedAt !== null &&
    html`<${Notice} tone="danger" title="The last backup failed">
      <p><${Time} at=${failedAt} />. Try again.</p>
    <//>`
  }
  ${
    key &&
    key.shownAt === null &&
    html`<${Notice} tone="warn" title="Save your backup key">
      <p>Nobody has saved it yet. Without this key your backups are lost.</p>
      <button
        type="button"
        class="small"
        aria-haspopup="dialog"
        onClick=${onKey}
      >
        Save the key
      </button>
    <//>`
  }
  ${restore && html`<${Restored} restore=${restore} backup=${taken} />`}`;
};
