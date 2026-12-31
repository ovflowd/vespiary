import { CLAIM_PREFIX } from '#orchestrator/constants.mjs';
import { identityOf, orchestratorSpecs } from '#orchestrator/instances.mjs';

import { WEB_CHANNEL_ID, WEB_DELAY_MS } from './constants.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { Person, Services } from '#services/types.d.ts' */
/** @import { ChatWait, ChatWaitCause } from './chat-wait.d.ts' */
/** @import { Clock } from './types.d.ts' */

/** States in which nothing is delivered until a human acts. */
const BLOCKED_STATES = /** @type {Record<string, ChatWaitCause>} */ ({
  needs_login: 'login',
  needs_setup: 'setup',
  failed: 'failed',
  'nudge pending submit': 'prompt',
});

/** Why the guard could not type into a session that otherwise looks fine. */
const BLOCKED_WAKES = /** @type {Record<string, ChatWaitCause>} */ ({
  login: 'login',
  setup: 'setup',
  'dialog open': 'prompt',
  'nudge pending submit': 'prompt',
  'delivery uncertain': 'prompt',
  'could not send to pane': 'prompt',
  'usage limit': 'limit',
});

/**
 * The orchestrator that answers a request: the one that claimed it, else the
 * first one running.
 *
 * @param {Services} services - Settings and claims
 * @param {string} requestId - The request
 * @returns {Promise<string | null>} Its id, or null when none is enabled
 */
const handlerOf = async (services, requestId) => {
  const section = await services.settings.get('orchestrator');
  const enabled = orchestratorSpecs(section).filter(spec => spec.enabled);
  const claim = await services.leases.get(
    `${CLAIM_PREFIX}request:${requestId}`
  );
  const holder = enabled.find(spec => spec.id === claim?.holder);

  return (holder ?? enabled[0])?.id ?? null;
};

/**
 * Why an orchestrator has not answered yet, from its last recorded state and
 * what its guard last saw. Only a cause is given: the reason in the event may
 * name projects the person cannot see.
 *
 * @param {{ services: Services, paths: Paths }} deps - State and settings
 * @param {string} requestId - The request it owes an answer to
 * @returns {Promise<ChatWaitCause>} The cause
 */
const causeOf = async ({ services, paths }, requestId) => {
  const id = await handlerOf(services, requestId);

  if (!id) {
    return 'stopped';
  }

  const { kv } = identityOf(id, paths);
  const stopped = await services.kv.get(kv, 'manualStop');
  const event = await services.eventsLog.orchestratorState(id);
  const state = String(event?.data.state ?? 'stopped');

  if (stopped || state === 'stopped') {
    return 'stopped';
  }

  const guard = await services.kv.get(kv, 'guard');

  if (guard?.usageLimit) {
    return 'limit';
  }

  const blocked =
    BLOCKED_STATES[state] ?? BLOCKED_WAKES[String(guard?.wakeReason)];

  if (blocked) {
    return blocked;
  }

  return state === 'working' || state === 'starting' ? 'busy' : 'stale';
};

/**
 * What a person's dashboard chat still waits for: whether the orchestrator
 * has the message, and once it is late, why.
 *
 * @param {{ services: Services, paths: Paths, clock: Clock }} deps - Requests,
 * orchestrator state and clock
 * @param {Pick<Person, 'id'>} person - Whose thread
 * @param {string} [conversationId] - Selected chat
 * @returns {Promise<ChatWait | null>} The wait, or null when nothing is owed
 */
export const chatWait = async (deps, person, conversationId) => {
  const owed = await deps.services.requests.owedInChat({
    personId: person.id,
    channelId: WEB_CHANNEL_ID,
    conversationId,
  });

  if (!owed) {
    return null;
  }

  const wait = {
    requestId: owed.id,
    since: owed.sentAt,
    delivered: owed.deliveredAt !== null,
  };

  if (owed.waitingOn === 'human') {
    return { ...wait, cause: 'owner' };
  }

  if (deps.clock.now() - owed.since < WEB_DELAY_MS) {
    return { ...wait, cause: null };
  }

  const cause = await causeOf(deps, owed.id);

  return { ...wait, cause };
};
