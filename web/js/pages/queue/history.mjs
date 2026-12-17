import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { setQuery } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Finished jobs on one page of the history. */
export const HISTORY_PAGE = 50;

/** The states of the history: jobs that finished and left the queue. */
export const HISTORY_STATES = ['succeeded', 'failed', 'cancelled'];

/**
 * @typedef {object} HistoryPage
 * @property {any[]} jobs - The jobs on the page, newest first
 * @property {number} total - How many jobs match the filters
 * @property {number} offset - How many of those are newer than the page
 */

/**
 * What a page of the history shows, as `51–100 of 340`.
 *
 * @param {HistoryPage} page - The page
 * @returns {string} The range and the total
 */
export const pageRange = ({ jobs, total, offset }) =>
  jobs.length === 0
    ? `0 of ${total}`
    : `${offset + 1}–${offset + jobs.length} of ${total}`;

/**
 * Previous and next buttons under the history, with the range shown; hidden
 * when everything fits on one page.
 *
 * @param {{ page: HistoryPage }} props - The page shown
 * @returns {Markup} The page controls
 */
export const Pager = ({ page }) => {
  const { jobs, total, offset } = page;
  const newer = offset > 0;
  const older = offset + jobs.length < total;
  if (!newer && !older) {
    return null;
  }

  return html`<nav class="pager" aria-label="History pages">
    <span class="muted small" aria-live="polite">${pageRange(page)}</span>
    <button
      type="button"
      class="small"
      disabled=${!newer}
      onClick=${() => setQuery({ after: jobs[0]?.id, before: null })}
    >
      <span aria-hidden="true">‹</span> Newer
    </button>
    <button
      type="button"
      class="small"
      disabled=${!older}
      onClick=${() => setQuery({ before: jobs.at(-1)?.id, after: null })}
    >
      Older <span aria-hidden="true">›</span>
    </button>
  </nav>`;
};

/**
 * Deletes finished jobs after a typed confirmation: the ones picked, or every
 * one matching the filters.
 *
 * @param
 * {{ ids?: string[], project: string, state: string, count: number }} options
 * - The picked jobs (else the filters apply), the filters, and how many jobs
 * that is
 * @returns {Promise<boolean>} False when the user backed out
 */
export const deleteJobs = async ({ ids, project, state, count }) => {
  const scope = [project, state].filter(Boolean).join(', ');
  const ok = await confirmAction({
    title: ids
      ? `Delete ${plural(count, 'selected job')}?`
      : `Delete every finished job${scope ? ` (${scope})` : ''}?`,
    body: `${plural(count, 'job')} will be deleted with their logs and results. Their token usage stays in the usage totals.`,
    confirmLabel: 'Delete jobs',
    danger: true,
    typed: 'delete',
  });
  if (!ok) {
    return false;
  }

  const result = await api.post(
    '/jobs/delete',
    ids
      ? { ids }
      : {
          all: true,
          ...(project ? { project } : {}),
          ...(state ? { state } : {}),
        }
  );
  toast(`Deleted ${plural(result?.deleted ?? 0, 'job')}.`, 'ok');

  return true;
};

/**
 * @typedef {object} DeleteButtonsProps
 * @property {string[]} selected - The ids of the picked jobs
 * @property {number} total - How many finished jobs match the filters
 * @property {string} project - The project filter
 * @property {string} state - The state filter
 * @property {() => void} onDeleted - Clears the selection and reloads
 */

/**
 * The history's delete buttons: the picked jobs, or all that match.
 *
 * @param {DeleteButtonsProps} props - The selection, the filters and what to
 * do after deleting
 * @returns {Markup} The buttons
 */
export const DeleteButtons = ({
  selected,
  total,
  project,
  state,
  onDeleted,
}) => {
  /**
   * Deletes the picked jobs, or every matching one.
   *
   * @param {boolean} picked - Only the picked jobs
   * @returns {() => Promise<void>} The click handler
   */
  const remove = picked => async () => {
    const deleted = await deleteJobs({
      ids: picked ? selected : undefined,
      project,
      state,
      count: picked ? selected.length : total,
    });
    if (deleted) {
      onDeleted();
    }
  };

  return html`<${ActionButton}
      class="danger"
      onClick=${remove(true)}
      disabled=${selected.length === 0}
    >
      <${Icon} name="trash" />Delete
      selected${selected.length ? ` (${selected.length})` : ''}
    <//>
    <${ActionButton}
      class="danger"
      onClick=${remove(false)}
      disabled=${total === 0}
    >
      Delete all matching
    <//>`;
};
