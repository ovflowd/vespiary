import { REPLAY_PAGE } from './constants.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { Auth, RouteContext, SseStream } from './types.d.ts' */
/** @import { EventView } from './auth/scope/events.mjs' */

/** The end of each caller's newest turn, which its next one waits for.
 * @type {Map<string, Promise<void>>} */
const replays = new Map();

/**
 * Waits until no other replay of the caller is reading: each page of stored
 * events is read and filtered, so many at once would slow the daemon for
 * everybody.
 *
 * @param {Auth} auth - Who asks for a replay
 * @returns {Promise<() => void>} Ends the turn
 */
const replayTurn = async auth => {
  const caller = `${auth.via}:${auth.personId ?? auth.tokenId ?? auth.actor}`;
  const before = replays.get(caller);
  const { promise, resolve } = /** @type {PromiseWithResolvers<void>} */ (
    Promise.withResolvers()
  );
  replays.set(caller, promise);
  await before;

  return () => {
    resolve();
    if (replays.get(caller) === promise) {
      replays.delete(caller);
    }
  };
};

/**
 * Reads one page of stored events and what of it the caller may hear, in the
 * caller's turn. The turn ends before anything is sent, so a slow client holds
 * back none of the caller's other streams.
 *
 * @param {RouteContext} ctx - The route context
 * @param
 * {{ auth: Auth, stream: SseStream, after: number, types: string[] | undefined, filter: EventView['filter'] }}
 * read - Who asks, their stream, the last event id read, the type filter and
 * the caller's scope
 * @returns {Promise<{ page: VespiaryEvent[], shown: VespiaryEvent[] }>} The
 * events read, and those to send
 */
export const replayPage = async (
  ctx,
  { auth, stream, after, types, filter }
) => {
  const done = await replayTurn(auth);

  try {
    /** @type {VespiaryEvent[]} */
    const shown = [];

    if (stream.closed()) {
      return { page: [], shown };
    }

    const page = await ctx.services.eventsLog.list({
      after,
      limit: REPLAY_PAGE,
      types,
    });

    for (const event of page) {
      if (stream.closed()) {
        break;
      }

      const visible = await filter(event);

      if (visible) {
        shown.push(visible);
      }
    }

    return { page, shown };
  } finally {
    done();
  }
};
