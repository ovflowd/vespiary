import { queueOn } from './channel-runtime.mjs';
import { phoneLinkAttempt } from './chat-link.mjs';
import { reportUnnamedSender, settleSender } from './unnamed-senders.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { ChannelRuntime, Router } from './types.d.ts' */

/**
 * @typedef {object} InboundDeps
 * @property {Router} router - Handles messages and reactions
 * @property {() => Promise<boolean>} leading - Whether this node still leads
 * @property {ModuleContext} ctx - People, the event log and the time
 * @property {Logger} log - Logger
 */

/**
 * @typedef {object} InboundEvent
 * @property {ChannelRuntime} runtime - The channel it came from
 * @property {'message' | 'reaction'} event - What it is
 * @property {unknown} raw - What the platform emitted
 */

/**
 * Logs a failure of a channel's inbound handling.
 *
 * @param {Logger} log - Logger
 * @param {ChannelRuntime} runtime - The channel
 * @returns {(error: unknown) => void} The failure handler
 */
const failureLogger = (log, runtime) => error =>
  log.error(
    { err: error, channel: runtime.id },
    'inbound message handling failed'
  );

/**
 * Hands one inbound event to the router, on the leader only.
 *
 * @param {InboundDeps} deps - Router, leadership check and module context
 * @param {InboundEvent} inbound - The event
 * @returns {Promise<(() => Promise<void>) | undefined>} The forward the router
 * left to run, if any
 */
const handle = async (deps, { runtime, event, raw: received }) => {
  const { ctx, router, leading } = deps;
  const lead = await leading();

  if (!lead) {
    return undefined;
  }

  const phoneLink = event === 'message' && phoneLinkAttempt(runtime, received);
  const raw = await (phoneLink
    ? received
    : settleSender(ctx, runtime, received));

  if (!raw) {
    runtime.stats.received += Number(event === 'message');
    runtime.stats.droppedUnknown += 1;

    return undefined;
  }

  if (event === 'reaction') {
    await router.handleReaction(runtime, raw);
    await reportUnnamedSender(ctx, runtime, received);

    return undefined;
  }

  const forward = await router.handleMessage(runtime, raw);

  if (!forward) {
    await reportUnnamedSender(ctx, runtime, received);
  }

  return forward;
};

/**
 * Routes an inbound platform event, in order per channel; a message for the
 * orchestrator then continues on the channel's forwards lane, so an approval
 * answer never waits behind a voice note.
 *
 * @param {InboundDeps} deps - Router, leadership check, module context and
 * logger
 * @param {InboundEvent} inbound - The event
 * @returns {void}
 */
export const routeInbound = (deps, inbound) => {
  const { runtime } = inbound;
  const onError = failureLogger(deps.log, runtime);

  queueOn(
    runtime,
    'chain',
    async () => {
      const forward = await handle(deps, inbound);

      if (forward) {
        queueOn(runtime, 'forwards', forward, onError);
      }
    },
    onError
  );
};
