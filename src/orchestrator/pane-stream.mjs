import { authOfSession } from '#api/auth/rights.mjs';
import { authOf } from '#api/helpers.mjs';
import { openSse } from '#api/sse.mjs';
import { VespiaryError } from '#core/errors.mjs';

/** @import { Auth, RouteContext, SseStream } from '#api/types.d.ts' */
/** @typedef {{text:string,columns?:number,height?:number,mode:string}} Frame */
/** @typedef {{stream:SseStream, principal:string, allowed?:()=>boolean, version:number}} Reader */
/** @typedef {{readers:Set<Reader>, timer?:NodeJS.Timeout, running:boolean}} Feed */

/** @type {WeakMap<Set<SseStream>, Map<string, Feed>>} */
const servers = new WeakMap();

/**
 * Subscribe before the initial lookup so a concurrent revocation wins.
 * @param {RouteContext} ctx - Server resources
 * @param {Auth} auth - Admitted admin
 * @param {SseStream} stream - Reader lifetime
 * @returns {Promise<()=>boolean>} Synchronous delivery guard
 */
const watchAdmin = async (ctx, auth, stream) => {
  const { services, events, clock } = ctx;
  const keys = new Set();
  stream.onClose(
    events.onRevocation(key => {
      if (keys.has(key)) {
        stream.close();
      }
    })
  );
  let expires = Infinity;
  if (auth.via === 'web') {
    keys.add('sessions');
    keys.add(`session:${auth.sessionHash}`);
    keys.add(`credential:${auth.credentialId}`);
    keys.add(`person:${auth.personId}`);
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
    keys.add(`token:${auth.tokenId}`);
    if (auth.scope) {
      keys.add(`scope:${auth.scope}`);
    }
    const token = await services.tokens.get(auth.tokenId ?? '');
    if (token.revoked || token.role !== 'admin') {
      return () => false;
    }
    expires = token.expiresAt ?? Infinity;
  }
  return () =>
    !stream.closed() && auth.role === 'admin' && clock.now() < expires;
};

/**
 * @param {Frame | undefined} last - Previous capture
 * @param {Frame} frame - Current capture
 */
const differs = (last, frame) =>
  last?.text !== frame.text ||
  last.height !== frame.height ||
  last.columns !== frame.columns ||
  last.mode !== frame.mode;

/**
 * Only the latest masked frame is retained. A reader that missed a delta
 * gets a full refresh once its socket drains.
 * @param {Feed} feed - Readers of one orchestrator
 * @param {()=>Promise<Frame>} capture - Masked controller snapshot
 */
const follow = (feed, capture) => {
  let version = 0;
  let delay = 800;
  /** @type {Frame | undefined} */
  let last;
  /** @type {string[]} */
  let previous = [];

  /** Schedule after capture so a slow tmux can never queue more work. */
  const update = async () => {
    try {
      const frame = await capture();
      const { text, mode, columns } = frame;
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
              mode,
              columns,
              height: frame.height,
              keep: prefix,
              lines: previous.slice(prefix),
            },
          });
          reader.version = version;
        }
      }
      delay = changed ? 800 : Math.min(delay * 2, 5000);
      if (feed.readers.size) {
        feed.timer = setTimeout(update, delay);
      }
    } catch {
      for (const { stream } of feed.readers) {
        stream.close();
      }
    }
  };
  void update();
};

/**
 * @param {import('fastify').FastifyRequest} request - Authenticated reader
 * @param {import('fastify').FastifyReply} reply - Event response
 * @param {RouteContext} ctx - Server resources
 * @param {{id:string,capture:()=>Promise<Frame>}} source - Canonical id and masked snapshot
 */
export const streamPane = async (request, reply, ctx, { id, capture }) => {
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
  const reader = { stream, principal, version: -1 };
  feed.readers.add(reader);
  stream.onClose(() => {
    feed.readers.delete(reader);
    if (!feed.readers.size) {
      clearTimeout(feed.timer);
      feeds.delete(id);
    }
  });
  try {
    reader.allowed = await watchAdmin(ctx, auth, stream);
    if (!reader.allowed()) {
      stream.close();
    } else if (!feed.running) {
      feed.running = true;
      follow(feed, capture);
    }
  } catch {
    stream.close();
  }
};
