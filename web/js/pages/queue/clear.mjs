import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { toast } from '../../lib/toast.mjs';

/**
 * Cancels every queued (or parked) job, of one project or all, after a typed
 * confirmation.
 *
 * @param {{ project: string, name: string, state: string }} options - Project
 * filter, its name and which state to clear
 * @returns {Promise<boolean>} False when the user backed out
 */
export const clearQueue = async ({ project, name, state }) => {
  const filter = { state, ...(project ? { project } : {}) };
  const data = await api.post('/queue/clear', { ...filter, preview: true });
  const ok = await confirmAction({
    title: project ? `Clear the queue of ${name}?` : 'Clear the whole queue?',
    bulk: {
      description:
        'The waiting jobs will be cancelled and running jobs will continue.',
      items: data.items,
      count: data.count,
    },
    confirmLabel: `Cancel ${bulkQuantity(data.count, `${state} job`)}`,
    dismissLabel: 'Keep jobs',
    danger: true,
    typed: 'clear',
  });
  if (!ok) {
    return false;
  }

  const result = await api.post('/queue/clear', {
    ...filter,
    expected: data.expected,
  });
  toast(`Cancelled ${plural(result?.cancelled ?? 0, 'job')}.`, 'ok');

  return true;
};
