import { readableProjects, sharesProject } from '#services/read-scope.mjs';

import {
  MENTION_NOTICE_SCAN_LIMIT,
  NAME_CHARS,
  STABLE_MENTION_PATTERN,
} from './constants.mjs';
import { enqueueInternal } from './outbox.mjs';
import { safeLabel } from './style.mjs';

/** @import { Clock } from '#core/types.d.ts' */
/** @import { Logger } from 'pino' */
/** @import {Services} from '#services/types.d.ts' */

/**
 * Resolve stable mentions to verified people and say who mentioned them, never
 * what was written.
 * @param {{services:Services,log?:Logger,clock:Clock}} deps - Notification services
 * @param {string} text - Stored message
 * @param {string|null|undefined} sender - Person who wrote it
 * @param {string} [projectId] - Scope to this project's readers
 */
export const notifyMentions = async (deps, text, sender, projectId) => {
  const ids = new Set(
    [...text.matchAll(STABLE_MENTION_PATTERN)]
      .slice(0, MENTION_NOTICE_SCAN_LIMIT)
      .map(match => match[1])
  );
  ids.delete(sender ?? '');
  if (!ids.size) {
    return;
  }
  try {
    const people = await deps.services.people.list();
    const author = people.find(person => person.id === sender);
    if (!author) {
      return;
    }
    const scope = await readableProjects(deps.services.projects, author);
    const recipientIds = [];
    for (const person of people.filter(candidate => ids.has(candidate.id))) {
      const recipient = await readableProjects(deps.services.projects, person);
      if (sharesProject(scope, recipient, projectId)) {
        recipientIds.push(person.id);
      }
    }
    if (recipientIds.length) {
      await enqueueInternal(
        deps.services,
        {
          kind: 'info',
          category: 'messages',
          text: `${safeLabel(author.name, NAME_CHARS) ?? 'Somebody'} mentioned you in Vespiary.`,
          recipientIds,
          mentionSenderId: author.id,
          projectId,
          dm: true,
        },
        deps.clock.now()
      );
    }
  } catch {
    deps.log?.warn('Could not queue mention notifications');
  }
};
