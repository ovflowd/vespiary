import { useCursorList } from '../../components/paging.mjs';
import { api } from '../../lib/api.mjs';

/** How many approvals one request loads. */
export const PAGE = 50;

/**
 * Starts with the most urgent approvals, breaking tied deadlines by id.
 * @param {string} [jobId] - Limit the notice to one job
 * @returns Pending cards and their continuation
 */
export const usePending = (jobId = '') =>
  useCursorList(
    jobId,
    async (cursor, signal) => {
      const params = new URLSearchParams(cursor || 'fromExpiry=0');
      if (jobId) {
        params.set('jobId', jobId);
      }
      const page = await api.get(
        `/approvals?view=summary&state=pending&limit=${PAGE}&${params}`,
        { signal }
      );
      const items = page.approvals;
      const last = items.at(-1);
      return {
        items,
        next:
          items.length === PAGE
            ? String(
                new URLSearchParams({
                  fromExpiry: String(last.expiresAt),
                  before: last.id,
                })
              )
            : null,
      };
    },
    ['approval.*']
  );
