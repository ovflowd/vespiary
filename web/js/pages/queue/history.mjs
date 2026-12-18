import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { Pager } from '../../components/list-controls.mjs';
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

/** Why deleting all matching jobs is off while a search narrows the list. */
export const SEARCH_BLOCKS_DELETE =
  'Clear the search first: this deletes every finished job of the project and state, not only the ones found.';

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
 * Newer and older pages of the history, with the range shown; nothing when
 * everything fits on one page.
 *
 * @param {{ page: HistoryPage }} props - The page shown
 * @returns {Markup} The page controls
 */
export const HistoryPager = ({ page }) => {
  const { jobs, total, offset } = page;

  return html`<${Pager}
    label="History pages"
    range=${pageRange(page)}
    hasPrevious=${offset > 0}
    hasNext=${offset + jobs.length < total}
    onPrevious=${() => setQuery({ after: jobs[0]?.id, before: null })}
    onNext=${() => setQuery({ before: jobs.at(-1)?.id, after: null })}
    previousLabel="Newer"
    nextLabel="Older"
  />`;
};

/**
 * Deletes finished jobs after a typed confirmation: the ones picked, or every
 * one matching the filters.
 *
 * @param
 * {{ ids?: string[], project: string, name:string,state: string }} options
 * - The picked jobs (else the filters apply), and the filters
 * @returns {Promise<boolean>} False when the user backed out
 */
const deleteJobs = async ({ ids, project, name, state }) => {
  const filter = ids
    ? { ids }
    : {
        all: true,
        ...(project ? { project } : {}),
        ...(state ? { state } : {}),
      };
  const { count, expected } = await api.post('/jobs/delete', {
    ...filter,
    preview: true,
  });
  const scope = [name, state].filter(Boolean).join(', ');
  const ok = await confirmAction({
    title: ids
      ? `Delete ${plural(count, 'selected job')}${name ? ` of ${name}` : ''}?`
      : `Delete every finished job${scope ? ` (${scope})` : ''}?`,
    body: `${project ? `Project ID: ${project}. ` : ''}${plural(count, 'job')} will be deleted with their logs and results. Their token usage stays in the usage totals.`,
    confirmLabel: 'Delete jobs',
    danger: true,
    typed: 'delete',
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/jobs/delete', { ...filter, expected });
  toast(`Deleted ${plural(result?.deleted ?? 0, 'job')}.`, 'ok');

  return true;
};

/**
 * @typedef {object} DeleteButtonsProps
 * @property {string[]} selected - The ids of the picked jobs
 * @property {number} total - How many finished jobs match the filters
 * @property {string} name - The project name
 * @property {string} project - The project filter
 * @property {string} state - The state filter
 * @property {boolean} [searching] - Whether a search narrows the list, which
 * a delete of all matching jobs would not honour
 * @property {() => void} onDeleted - Clears the selection and reloads
 */

/**
 * The history's delete buttons: the picked jobs, or all that match the
 * project and state, which is off while a search narrows the list.
 *
 * @param {DeleteButtonsProps} props - The selection, the filters and what to
 * do after deleting
 * @returns {Markup} The buttons
 */
export const DeleteButtons = ({
  selected,
  name,
  total,
  project,
  state,
  searching = false,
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
      name,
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
      denied=${searching ? SEARCH_BLOCKS_DELETE : null}
    >
      <${Icon} name="trash" />Delete all matching
    <//>`;
};
