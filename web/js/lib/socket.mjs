import {
  API_BASE,
  LIVE_CHECK_MS,
  LIVE_OPEN_TIMEOUT_MS,
  LIVE_REOPEN_SPREAD_MS,
  LIVE_RETRY_MS,
  LIVE_SILENCE_MS,
} from './constants.mjs';
import { liveProtocols, viewUrl } from './page-key.mjs';

/** @import { LiveStream } from '../types.d.ts' */

/** The states of a stream, numbered as those of an `EventSource`. */
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

/** The daemon's close code when the session ended or the person was changed. */
const ACCESS_CHANGED = 4001;

/**
 * One stream of the page, with what the dashboard uses of an `EventSource`.
 * It becomes one when the page's socket turns out to be blocked.
 */
class Stream {
  /** Its id on the open socket, 0 while the daemon was not asked for it. */
  id = 0;

  /** What came so far of a large frame. */
  parts = '';

  /**
   * The last event id it got, after which the daemon goes on.
   *
   * @type {string | undefined}
   */
  last;

  #state = CONNECTING;
  #target = new EventTarget();
  #leave;

  /** @type {[string, (event: any) => void][]} */
  #listeners = [];

  /** @type {EventSource | undefined} */
  #source;

  /**
   * Creates a stream nothing was asked for yet.
   *
   * @param {string} path - Path below /api/v1
   * @param {string | undefined} last - The event id to go on after
   * @param {(stream: Stream) => void} leave - Called when the page closes it
   */
  constructor(path, last, leave) {
    this.path = path;
    this.last = last;
    this.#leave = leave;
  }

  /**
   * Whether it connects, is open or closed, as an `EventSource` counts.
   *
   * @returns {number} The state
   */
  get readyState() {
    return this.#source?.readyState ?? this.#state;
  }

  /**
   * Calls `listener` for each event of a type.
   *
   * @param {string} type - `open`, `error`, `message` or a named event
   * @param {(event: any) => void} listener - Receives the event
   * @returns {void}
   */
  addEventListener(type, listener) {
    this.#listeners.push([type, listener]);
    (this.#source ?? this.#target).addEventListener(type, listener);
  }

  /**
   * Stops it for good.
   *
   * @returns {void}
   */
  close() {
    this.#state = CLOSED;
    this.#source?.close();
    this.#leave(this);
  }

  /**
   * Changes its state and tells the page.
   *
   * @param {number} state - The new state
   * @returns {void}
   */
  turn(state) {
    this.#state = state;
    this.#target.dispatchEvent(new Event(state === OPEN ? 'open' : 'error'));
  }

  /**
   * Hands the page an event, its data as text like that of an `EventSource`.
   *
   * @param {{ event?: string, eventId?: string, data: unknown }} frame - The
   * event
   * @returns {void}
   */
  deliver({ event = 'message', eventId = this.last, data }) {
    this.last = eventId;
    this.#target.dispatchEvent(
      new MessageEvent(event, { data: JSON.stringify(data) })
    );
  }

  /**
   * Goes on as an `EventSource`, for the listeners it has.
   *
   * @returns {void}
   */
  fallBack() {
    this.#source = new EventSource(viewUrl(this.path));
    for (const [type, listener] of this.#listeners) {
      this.#source.addEventListener(type, listener);
    }
  }
}

/**
 * The one WebSocket all live streams of a page share: browsers open only six
 * connections per host over plain HTTP, and each `EventSource` of each tab
 * holds one. A lost socket opens again and its streams go on where they were.
 * If the first one does not open, as behind a proxy that blocks it, the page
 * uses an `EventSource` per stream until it is loaded again.
 */
export class LiveSocket {
  /** @type {Set<Stream>} */
  #streams = new Set();

  /** @type {WebSocket | null} */
  #socket = null;

  /**
   * The next thing to do: give up on opening, look for silence or try again.
   *
   * @type {ReturnType<typeof setTimeout> | undefined}
   */
  #timer;

  /** When the last frame came, 0 until the socket opens. */
  #heard = 0;

  /** Ids only grow, so a late frame never looks like another stream's. */
  #lastId = 0;

  /** Whether a socket opened since the page was loaded. */
  #worked = false;

  /** Whether the session must be checked once the next socket opens. */
  #changed = false;

  #blocked = false;
  #bound = false;
  #recheck;

  /**
   * Creates it closed: the first stream opens it.
   *
   * @param {() => void} recheck - Called when a lost socket does not open
   * again: the session may be over, and a browser does not say why. Also after
   * one the daemon closed because the session or the person changed.
   */
  constructor(recheck) {
    this.#recheck = recheck;
  }

  /**
   * Opens a stream.
   *
   * @param {string} path - Path below /api/v1
   * @param {string} [last] - The event id it goes on after
   * @returns {LiveStream} The stream, which may still be connecting
   */
  open(path, last) {
    if (this.#blocked) {
      return new EventSource(viewUrl(path));
    }

    this.#bindLifecycle();
    const stream = new Stream(path, last, closed => this.#leave(closed));
    this.#streams.add(stream);
    this.#ask(stream);
    this.#connect();

    return stream;
  }

  /**
   * Watches the page itself: one in the back/forward cache must not hold the
   * socket, and a computer that slept may have lost it without a word.
   *
   * @returns {void}
   */
  #bindLifecycle() {
    if (this.#bound) {
      return;
    }

    this.#bound = true;
    window.addEventListener('pagehide', () => {
      this.#drop();
      this.#interrupt();
    });
    window.addEventListener('pageshow', () => {
      if (this.#streams.size > 0) {
        this.#connect();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.#heard) {
        this.#watch();
      }
    });
  }

  /**
   * Opens the socket, unless there is one or a pause before the next.
   *
   * @returns {void}
   */
  #connect() {
    if (this.#socket || this.#timer !== undefined) {
      return;
    }

    this.#wait(() => this.#lose(), LIVE_OPEN_TIMEOUT_MS);
    try {
      this.#socket = new WebSocket(
        `${location.origin.replace('http', 'ws')}${API_BASE}/live`,
        liveProtocols()
      );
    } catch {
      // Some browsers throw where a policy forbids it.
      this.#lose();

      return;
    }

    this.#listen(this.#socket);
  }

  /**
   * Follows a socket for as long as it is the page's.
   *
   * @param {WebSocket} socket - The socket just created
   * @returns {void}
   */
  #listen(socket) {
    socket.addEventListener('open', () => {
      if (this.#socket === socket) {
        this.#worked = true;
        this.#heard = Date.now();
        this.#watch();
        for (const stream of this.#streams) {
          this.#ask(stream);
        }

        if (this.#changed) {
          this.#changed = false;
          this.#recheck();
        }
      }
    });
    socket.addEventListener('message', ({ data }) => {
      if (this.#socket === socket) {
        this.#receive(JSON.parse(data));
      }
    });
    socket.addEventListener('close', ({ code }) => {
      if (this.#socket === socket) {
        this.#changed ||= code === ACCESS_CHANGED;
        this.#lose();
      }
    });
  }

  /**
   * Plans the next thing to do instead of the one before.
   *
   * @param {() => void} step - What to do
   * @param {number} ms - When
   * @returns {void}
   */
  #wait(step, ms) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      step();
    }, ms);
  }

  /**
   * Gives up on a socket that has been silent for too long. Compares times
   * because timers stand still while a computer sleeps.
   *
   * @returns {void}
   */
  #watch() {
    if (Date.now() - this.#heard > LIVE_SILENCE_MS) {
      this.#lose();
    } else {
      this.#wait(() => this.#watch(), LIVE_CHECK_MS);
    }
  }

  /**
   * Asks the daemon for a stream the page still wants and does not have.
   *
   * @param {Stream} stream - The stream
   * @returns {void}
   */
  #ask(stream) {
    if (!this.#heard || stream.id || !this.#streams.has(stream)) {
      return;
    }

    this.#lastId += 1;
    stream.id = this.#lastId;
    stream.parts = '';
    this.#socket?.send(
      JSON.stringify({ id: stream.id, get: stream.path, last: stream.last })
    );
  }

  /**
   * Takes a frame of the daemon. A heartbeat names no stream, and one the page
   * closed may still get what was on its way. A large frame comes in parts, so
   * other streams get theirs in between.
   *
   * @param {{ id?: number, open?: true, end?: true, retry?: true, event?: string, eventId?: string, data: unknown, part?: string, last?: boolean }} frame
   * - The frame
   * @returns {void}
   */
  #receive(frame) {
    this.#heard = Date.now();
    const stream = [...this.#streams].find(({ id }) => id === frame.id);
    if (!stream) {
      return;
    }

    if (frame.part !== undefined) {
      stream.parts += frame.part;
      if (frame.last) {
        const whole = JSON.parse(stream.parts);
        stream.parts = '';
        this.#receive(whole);
      }
    } else if (frame.open) {
      stream.turn(OPEN);
    } else if (!frame.end) {
      stream.deliver(frame);
    } else if (frame.retry) {
      stream.id = 0;
      setTimeout(() => this.#ask(stream), LIVE_RETRY_MS);
      stream.turn(CONNECTING);
    } else {
      stream.id = 0;
      this.#leave(stream);
      stream.turn(CLOSED);
    }
  }

  /**
   * Forgets a stream the page closed or the daemon refused, and closes the
   * socket after the last one.
   *
   * @param {Stream} stream - The stream
   * @returns {void}
   */
  #leave(stream) {
    this.#streams.delete(stream);
    if (this.#streams.size === 0) {
      this.#drop();
    } else if (stream.id) {
      this.#socket?.send(JSON.stringify({ id: stream.id, close: true }));
      stream.id = 0;
    }
  }

  /**
   * Closes the socket, without waiting for it, and drops what was planned.
   *
   * @returns {void}
   */
  #drop() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#heard = 0;
    const socket = this.#socket;
    this.#socket = null;
    socket?.close();
  }

  /**
   * Tells streams that they wait for the next socket.
   *
   * @param {Iterable<Stream>} [streams] - Which ones, by default all
   * @returns {void}
   */
  #interrupt(streams = this.#streams) {
    for (const stream of streams) {
      stream.id = 0;
      stream.turn(CONNECTING);
    }
  }

  /**
   * Tries again after a pause once the socket was lost or did not open. A page
   * where none ever opened does without.
   *
   * @returns {void}
   */
  #lose() {
    if (!this.#worked) {
      this.#fallBack();

      return;
    }

    const refused = !this.#heard;
    this.#drop();
    this.#wait(
      () => this.#connect(),
      LIVE_RETRY_MS + Math.random() * LIVE_REOPEN_SPREAD_MS
    );
    // A daemon that stops ends some streams before the socket. Those wait
    // already: a second error would tell them that coming back failed.
    this.#interrupt([...this.#streams].filter(({ id }) => id || refused));

    // Not yet for a lost one, whatever its close code: the daemon also closes
    // it while this page signs out, and must not be asked before that is done.
    if (refused) {
      this.#recheck();
    }
  }

  /**
   * Turns every stream into an `EventSource`, for as long as the page lives.
   *
   * @returns {void}
   */
  #fallBack() {
    this.#blocked = true;
    this.#drop();
    for (const stream of this.#streams) {
      stream.fallBack();
    }
    this.#streams.clear();
  }
}
