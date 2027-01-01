/** What a project's merge queues hold, for its rules page. */

import { mergeEntries } from './merge-queue.mjs';
import { statusReason } from './merge-reasons.mjs';

/**
 * @param {any[]} lanes - The merge queues the viewer may see
 * @param {string} projectId - The project
 * @returns {{ id: string, title: string, reason: string }[]} What waits in the
 * project's queues, and why
 */
export const waitingNow = (lanes, projectId) =>
  lanes
    .filter(lane => lane.project === projectId)
    .flatMap(lane => {
      const entries = /** @type {any[]} */ (mergeEntries([lane]));
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      const paused = lane.paused
        ? [
            {
              id: lane.key,
              title: `The queue for ${lane.base} is paused`,
              reason: lane.pauseReason ?? 'Somebody paused it.',
            },
          ]
        : [];

      return [
        ...paused,
        ...entries
          .filter(
            entry => !['landed', 'landed-equivalent'].includes(entry.state)
          )
          .map(entry => ({
            id: entry.id,
            title: entry.title ?? entry.id,
            reason: statusReason(entry, byId) ?? 'Waiting its turn.',
          })),
      ];
    });
