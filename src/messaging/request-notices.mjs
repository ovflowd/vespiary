import { recipientsFor } from '#access/index.mjs';

import { enqueueInternal } from './outbox.mjs';
import { short } from './progress-lines.mjs';
import { todo } from './style.mjs';

/** @import {HubDeps} from './types.d.ts' */
/** @import {VespiaryEvent} from '#core/types.d.ts' */

/** @param {HubDeps} deps - Services and clock
 * @param {VespiaryEvent} event - Newly human-owned thread
 */
export const humanRequest = async (deps, event) => {
  const settings = deps.hub.messagingSettings();
  if (settings.progress.level !== 'attention' && !settings.notifications) {
    return;
  }
  if (event.data.waitingOn !== 'human') {
    return;
  }
  const request = await deps.services.requests.get(
    String(event.data.requestId ?? event.subjectId)
  );
  if (
    request.waitingOn !== 'human' ||
    request.approvalRef ||
    request.kind === 'info' ||
    (request.kind === 'blocker' && event.type !== 'request.escalated')
  ) {
    return;
  }
  const people = await deps.services.people.list();
  const owners = recipientsFor(
    { permission: 'instance.owner', resource: { scope: 'system' } },
    people
  );
  await enqueueInternal(
    deps.services,
    {
      kind: 'question',
      category: 'questions',
      requestId: request.id,
      ownerOnly: true,
      recipientIds: owners
        .filter(owner => owner.id !== request.personId)
        .map(owner => owner.id),
      text: `Request ${short(request.id)} is waiting for your answer.\n${todo('answer it under Requests on the dashboard.')}`,
    },
    deps.clock.now()
  );
};
