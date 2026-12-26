import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { toast } from '../../lib/toast.mjs';

export const HISTORY_PAGE = 50;
export const HISTORY_STATES = ['succeeded', 'failed', 'cancelled'];

/** @param {string[]} ids - Explicit selection
 * @param {{project:string,state:string,q:string}} filters - Resolved job filters
 * @param {boolean} all - Use the filter across pages
 * @returns {{
 * q?: string | undefined;
 * state?: string | undefined;
 * project?: string | undefined;
 * all: boolean;
 * ids?: undefined
 * } | { ids: string[] }} The selected job IDs or the filters for deleting all
 * matches
 */
export function deletionScope(ids, { project, state, q }, all) {
  return all
    ? {
        all: true,
        ...(project && { project }),
        ...(state && { state }),
        ...(q && { q }),
      }
    : { ids };
}

/**
 * @param {ReturnType<typeof deletionScope>} filter - Confirmed scope
 * @returns {Promise<{count: number; expected: string}>} The deletion preview
 * and its confirmation token
 */
export const previewJobs = filter =>
  api.post('/jobs/delete', { ...filter, preview: true });
/** @param {ReturnType<typeof deletionScope>} filter - Confirmed scope
 * @param {string} [expected] - Reviewed set */
export async function deleteJobs(filter, expected) {
  if (!expected) {
    throw new Error('Review the matching jobs before deleting.');
  }
  const result = await api.post('/jobs/delete', { ...filter, expected });
  toast(`Deleted ${plural(result.deleted, 'job')}.`, 'ok');
}
