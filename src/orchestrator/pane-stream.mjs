import { authOf } from '#api/auth/caller.mjs';
import {
  authOfSession,
  authOfToken,
  revocationKeys,
} from '#api/auth/rights.mjs';
import { accessHolds } from '#api/auth/scope/stream-access.mjs';
import { readsEveryChat } from '#api/auth/scope/visibility.mjs';
import { closeWhenAccessEnds, openSse } from '#api/sse.mjs';
import { VespiaryError } from '#core/errors.mjs';

/** @import { FastifyReply, FastifyRequest } from 'fastify' */
/** @import { Auth, RouteContext, SseStream } from '#api/types.d.ts' */
/** @import { ConsoleSize } from '#web/lib/console-size.mjs' */
/** @typedef {(size?:ConsoleSize)=>Promise<boolean>} Resize */
/** @typedef {{attached?:boolean,text:string,columns?:number,height?:number,mode:string}} Frame */
/** @typedef {{size?:ConsoleSize,stream:SseStream, principal:string, allowed?:()=>boolean, version:number}} Reader */
/** @typedef {{sized?:boolean, readers:Set<Reader>, timer?:NodeJS.Timeout, running:boolean}} Feed */

/** @type {WeakMap<Set<SseStream>, Map<string, Feed>>} */
const servers = new WeakMap();

/**
 * @param {RouteContext['services']} services - The requests
 * @param {Auth} auth - The reader
 * @param {{holds:() => Promise<boolean>,since:() => number|undefined}} checks
 * - Whether their access holds, and when the console's conversation began
 * @returns {() => Promise<boolean>} Whether they may still read the console
 */
const stillReads =
  (services, auth, { holds, since }) =>
  async () => {
    const kept = await holds();
    return kept && readsEveryChat(services, auth, since());
  };

/**
 * @param {SseStream} stream - The console
 * @param {() => Promise<boolean>} reads - Whether its reader still may
 * @returns {Promise<void>}
 */
const closeUnless = async (stream, reads) => {
  const open = await reads().catch(() => false);
  if (!open) {
    stream.close();
  }
};

/**
 * Subscribe before the initial lookup so a concurrent revocation wins.
 * @param {RouteContext} ctx - Server resources
 * @param {Auth} auth - Admitted admin
 * @param {SseStream} stream - Reader lifetime
 * @param {() => number|undefined} since - When the console's conversation began
 * @returns {Promise<()=>boolean>} Synchronous delivery guard
 */
const watchAdmin = async (ctx, auth, stream, since) => {
  const { services, events, clock } = ctx;
  const keys = revocationKeys(auth);
  stream.onClose(
    events.onRevocation(key => {
      if (keys.has(key)) {
        stream.close();
      }
    })
  );
  let expires = Infinity;
  if (auth.via === 'web') {
    const session = await services.webSessions.lookup(auth.sessionHash ?? '');
    if (
      !session ||
      session.personId !== auth.personId ||
      authOfSession(session).role !== 'admin'
    ) {
      return () => false;
    }
    expires = session.expiresAt;
  } else if (auth.via === 'token') {
    const token = await services.tokens.lookup(auth.tokenId ?? '');
    if (!token || authOfToken(token).role !== 'admin') {
      return () => false;
    }
    expires = token.expiresAt ?? Infinity;
  }
  // Another member of the cluster revokes without a word here, and so does
  // moving a passkey to another person.
  const holds = await accessHolds(services, auth);
  // Somebody else's private chat may arrive while the console is open.
  const reads = stillReads(services, auth, { holds, since });
  closeWhenAccessEnds(stream, reads, () => stream.close());
  for (const type of [
    'request.posted',
    'request.replied',
    'request.reopened',
  ]) {
    stream.onClose(events.on(type, () => closeUnless(stream, reads)));
  }
  const judged = since();
  // Judged without a start, every chat counted, which holds for any.
  /** @returns {boolean} Whether no older text can show than was judged */
  const holdsFor = () => judged === undefined || Number(since()) >= judged;
  // One may have arrived since the route let them in.
  await closeUnless(stream, reads);
  return () =>
    !stream.closed() &&
    auth.role === 'admin' &&
    clock.now() < expires &&
    // Older text than was judged: the reader connects and is judged again.
    holdsFor();
};

/**
 * @param {Frame | undefined} last - Previous capture
 * @param {Frame} frame - Current capture
 * @returns {boolean} Whether any client-visible field needs a new frame.
 */
const differs = (last, frame) =>
  last?.text !== frame.text ||
  last.height !== frame.height ||
  last.columns !== frame.columns ||
  last.attached !== frame.attached ||
  last.mode !== frame.mode;

/**
 * @param {Feed} feed - Readers of a shared window
 * @param {Resize|undefined} resize - Guarded resize operation
 * @returns {Promise<boolean | undefined>}
 * The attachment state after resize, if it could be negotiated.
 */
const negotiate = async (feed, resize) => {
  const viewer = [...feed.readers].findLast(
    reader => reader.size && reader.allowed?.()
  );
  let attached;
  if (resize && (viewer || feed.sized)) {
    feed.sized = !!viewer;
    attached = await resize(viewer?.size);
  }
  return attached;
};

/**
 * @param {Feed} feed - Shared window
 * @param {Frame} frame - Current masked frame
 * @param {{changed:boolean,version:number,keep:number,previous:string[]}} delta - Incremental output
 */
const publish = (feed, frame, { changed, version, keep, previous }) => {
  for (const reader of feed.readers) {
    const { stream } = reader;
    if (!reader.allowed) {
      continue;
    }
    if (!reader.allowed()) {
      stream.close();
    } else if (reader.version !== version && stream.ready()) {
      const prefix = changed && reader.version === version - 1 ? keep : 0;
      stream.send({
        data: {
          attached: frame.attached,
          mode: frame.mode,
          columns: frame.columns,
          height: frame.height,
          keep: prefix,
          lines: previous.slice(prefix),
        },
      });
      reader.version = version;
    }
  }
};

/**
 * Only the latest masked frame is retained. A reader that missed a delta
 * gets a full refresh once its socket drains.
 * @param {Feed} feed - Readers of one orchestrator
 * @param {()=>Promise<Frame>} capture - Masked controller snapshot
 * @param {Resize|undefined} resize - Negotiate before capture
 */
const follow = (feed, capture, resize) => {
  let version = 0;
  let delay = 800;
  /** @type {Frame | undefined} */
  let last;
  /** @type {string[]} */
  let previous = [];

  /** Schedule after capture so a slow tmux can never queue more work. */
  const update = async () => {
    try {
      let attached;
      if (resize) {
        attached = await negotiate(feed, resize);
      }
      const began = performance.now();
      const snapshot = await capture();
      const took = performance.now() - began;
      const frame = { ...snapshot, attached };
      const { text } = frame;
      const changed = differs(last, frame);
      let keep = 0;
      if (changed) {
        const output = text.replace(/\n$/u, '');
        const lines = output.split('\n').slice(-2000);
        while (keep < lines.length && lines[keep] === previous[keep]) {
          keep++;
        }
        previous = lines;
        last = frame;
        version++;
      }
      publish(feed, frame, { changed, version, keep, previous });
      delay = changed ? 800 : Math.min(delay * 2, 5000);
      if (frame.mode === 'headless') {
        // Here the time went into masking, which blocks the daemon. A terminal
        // capture mostly waits for tmux.
        delay = Math.max(delay, 10 * took);
      }
      if (feed.readers.size) {
        feed.timer = setTimeout(update, delay);
      }
    } catch {
      for (const { stream } of feed.readers) {
        stream.close();
      }
    }
  };
  if (resize && [...feed.readers].some(reader => reader.size)) {
    feed.timer = setTimeout(update, 150);
  } else {
    void update();
  }
};

/**
 * @param {Map<string,Feed>} feeds - Active windows
 * @param {{id:string,feed:Feed,reader:Reader,resize?:Resize}} subscription - Reader lifetime
 */
const subscribe = (feeds, { id, feed, reader, resize }) => {
  if (!feed.readers.size) {
    clearTimeout(feed.timer);
  }
  feed.readers.add(reader);
  reader.stream.onClose(() => {
    feed.readers.delete(reader);
    if (!feed.readers.size) {
      clearTimeout(feed.timer);
      if (!feed.sized || !resize) {
        feeds.delete(id);
      } else {
        // Retire this capture loop even if a command is still in flight.
        /** @type {Feed} */
        const pending = { readers: new Set(), running: false, sized: true };
        feeds.set(id, pending);
        // A size change reconnects EventSource. Avoid bouncing via the default.
        pending.timer = setTimeout(async () => {
          if (feeds.get(id) === pending) {
            feeds.delete(id);
            try {
              await resize();
            } catch {
              // The controller may already have stopped.
            }
          }
        }, 350).unref();
      }
    }
  });
};

/**
 * @param {FastifyRequest} request - Authenticated reader
 * @param {FastifyReply} reply - Event response
 * @param {RouteContext} ctx - Server resources
 * @param {{size?:ConsoleSize,resize?:Resize,id:string,capture:()=>Promise<Frame>,since?:()=>number|undefined}} source - Canonical id, masked snapshot and when its conversation began
 */
export const streamPane = async (
  request,
  reply,
  ctx,
  { id, capture, size, resize, since = () => undefined }
) => {
  const auth = authOf(request);
  const principal = `${auth.via}:${auth.personId ?? auth.tokenId ?? auth.actor}`;
  const limits = await ctx.services.settings.get('dashboard');
  const feeds = servers.get(ctx.streams) ?? new Map();
  servers.set(ctx.streams, feeds);
  const readers = [...feeds.values()].flatMap(feed => [...feed.readers]);
  if (
    readers.length >= limits.paneStreamsTotal ||
    readers.filter(reader => reader.principal === principal).length >=
      limits.paneStreamsPerPrincipal
  ) {
    throw new VespiaryError(
      'E_RATE_LIMITED',
      'Too many live console streams. Close another console and try again.'
    );
  }

  const stream = openSse(request, reply, ctx);
  if (stream.closed()) {
    return;
  }
  /** @type {Feed} */
  const feed = feeds.get(id) ?? { readers: new Set(), running: false };
  feeds.set(id, feed);
  /** @type {Reader} */
  const reader = { stream, principal, version: -1, size };
  subscribe(feeds, { id, feed, reader, resize });
  try {
    reader.allowed = await watchAdmin(ctx, auth, stream, since);
    if (!reader.allowed()) {
      stream.close();
    } else if (!feed.running) {
      feed.running = true;
      follow(feed, capture, resize);
    }
  } catch {
    stream.close();
  }
};
