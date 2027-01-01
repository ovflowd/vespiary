import { recipientsFor } from '#access/index.mjs';

import { REQUEST_TITLE_CHARS } from './constants.mjs';
import { enqueueInternal } from './outbox.mjs';
import { short } from './progress-lines.mjs';
import { answerRequest, safeLabel } from './style.mjs';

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
  const { publicUrl } = await deps.services.settings.get('instance');
  const title = safeLabel(request.title, REQUEST_TITLE_CHARS);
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
      title,
      text: `${title ? 'This request' : `Request ${short(request.id)}`} is waiting for your answer.\n${answerRequest(publicUrl, request.id)}`,
    },
    deps.clock.now()
  );
};
