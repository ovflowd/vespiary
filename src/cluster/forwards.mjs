import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS, SECOND_MS } from '#core/constants.mjs';
import { every } from '#core/schedule.mjs';

import { MAX_BACKOFF_STEPS, WARN_EVERY_FAILURES } from './constants.mjs';
import { explain, holdOnce, needsPerson } from './forward-ssh.mjs';
import {
  forgetState,
  forgetStates,
  noteState,
  targetText,
} from './forward-state.mjs';

/** @import { FastifyInstance } from 'fastify' */
/** @import { Logger } from 'pino' */
/** @import { Forward } from '#services/types.d.ts' */
/** @import { Module, ModuleContext } from '#src/types.d.ts' */
/** @import { ForwardState } from './types.d.ts' */

/**
 * @typedef {object} Runtime
 * @property {ModuleContext} ctx - The module context
 * @property {Logger} log - The log
 * @property {FastifyInstance['openEntrance']} openEntrance - Lets a machine in
 * @property {Map<string, Held>} held - The connections, by id
 */

/**
 * @typedef {object} Held
 * @property {Forward} forward - The connection
 * @property {AbortController} controller - Ends it
 * @property {Promise<void>} done - Settles once it has ended
 */

/**
 * @typedef {object} Down
 * @property {string} error - Why a connection is down now
 * @property {boolean} refused - Whether only a person can mend that
 */

/** How often to look for new, moved and ended connections. */
const LOOK_MS = 2 * SECOND_MS;

/**
 * The waits between tries double from the first to the last, which is short
 * enough to have a machine back within half a minute of its start.
 */
const RETRY_MIN_MS = SECOND_MS;
const RETRY_MAX_MS = 20 * SECOND_MS;

/**
 * A machine may ban an address after five refused sign-ins within ten minutes,
 * as fail2ban does, and from the same home network that is the user's own too.
 */
const REFUSED_TRIES = 4;
const REFUSED_RETRY_MS = 10 * MINUTE_MS;

/** How long a connection has to be up before the waits start over. */
const STEADY_MS = 30 * SECOND_MS;

/**
 * How long to wait before the next try.
 *
 * @param {number} failures - How many tries failed before this one
 * @param {number} refusals - How many in a row only a person can mend. They
 * mend it with a command that tries again at once
 * @returns {number} The time in ms
 */
export const retryMs = (failures, refusals) =>
  refusals >= REFUSED_TRIES
    ? REFUSED_RETRY_MS
    : Math.min(
        RETRY_MAX_MS,
        RETRY_MIN_MS * 2 ** Math.min(failures, MAX_BACKOFF_STEPS)
      );

/**
 * Lets a machine in and connects to it, until that connection ends.
 *
 * @param {Runtime} runtime - The runtime
 * @param {Held} held - The connection
 * @param {() => Promise<void>} onReady - What to do once it is up
 * @returns {Promise<Down>} Why it is down now
 */
const holdOne = async ({ ctx, openEntrance }, held, onReady) => {
  const { id, target } = held.forward;
  // Beside the admin socket, where a path is short enough for one.
  const socket = join(dirname(ctx.config.socket), `${id}.sock`);
  const entrance = await openEntrance(socket, `ssh://${targetText(target)}`);

  try {
    const outcome = await holdOnce(ctx, held.forward, {
      socket,
      signal: held.controller.signal,
      onReady,
    });

    return {
      error: explain(held.forward, outcome),
      refused: needsPerson(outcome),
    };
  } finally {
    await entrance.close();
  }
};

/**
 * Lets a machine in until the connection ends, and never fails.
 *
 * @param {Runtime} runtime - The runtime
 * @param {Held} held - The connection
 * @param {() => Promise<void>} onReady - What to do once it is up
 * @returns {Promise<Down>} Why it is down now
 */
const holdSafely = async (runtime, held, onReady) => {
  try {
    const down = await holdOne(runtime, held, onReady);

    return down;
  } catch (error) {
    runtime.log.warn({ err: error }, 'could not start an SSH connection');

    return {
      error: 'The primary could not start the connection. Its log says why.',
      refused: false,
    };
  }
};

/**
 * Keeps one connection up until told to end it, and notes how it is.
 *
 * @param {Runtime} runtime - The runtime
 * @param {Held} held - The connection
 * @returns {Promise<void>}
 */
const keep = async (runtime, held) => {
  const { ctx } = runtime;
  const { signal } = held.controller;
  const log = runtime.log.child({ machine: targetText(held.forward.target) });
  let failures = 0;
  let refusals = 0;
  /** When it came up, on the clock of the process. */
  let upAt = Infinity;
  /** @type {number | null} */
  let downSince = null;

  /**
   * Notes how the connection is. It matters more than the note.
   *
   * @param {ForwardState} state - How it is
   * @returns {Promise<void>}
   */
  const note = async state => {
    try {
      await noteState(ctx, held.forward, state);
    } catch (error) {
      log.warn({ err: error }, 'could not note how an SSH connection is');
    }
  };

  /**
   * Notes that the machine reaches this primary.
   *
   * @returns {Promise<void>}
   */
  const onReady = async () => {
    upAt = performance.now();
    downSince = null;
    log.info('SSH connection to a node up');
    await note({ state: 'connected', since: ctx.clock.now(), error: null });
  };

  while (!signal.aborted) {
    const { error, refused } = await holdSafely(runtime, held, onReady);

    if (signal.aborted) {
      return;
    }

    // Not when something ends it right away each time, as another primary with
    // the same key does.
    if (performance.now() - upAt >= STEADY_MS) {
      failures = 0;
    }

    upAt = Infinity;
    refusals = refused ? refusals + 1 : 0;

    const loud = failures % WARN_EVERY_FAILURES === 0;
    const waitMs = retryMs(failures, refusals);

    downSince ??= ctx.clock.now();
    log[loud ? 'warn' : 'debug'](
      { failures, error },
      'SSH connection to a node down'
    );
    await note({ state: 'down', since: downSince, error });
    failures += 1;

    try {
      await sleep(waitMs, undefined, { signal });
    } catch {
      // Told to end.
    }
  }
};

/**
 * Starts to keep a connection up.
 *
 * @param {Runtime} runtime - The runtime
 * @param {Forward} forward - The connection
 * @returns {void}
 */
const begin = (runtime, forward) => {
  /** @type {Held} */
  const held = {
    forward,
    controller: new AbortController(),
    done: Promise.resolve(),
  };

  held.done = keep(runtime, held);
  runtime.held.set(forward.id, held);
};

/**
 * Ends the connections whose token ended, starts new ones, and starts those
 * again that somebody changed.
 *
 * @param {Runtime} runtime - The runtime
 * @returns {Promise<void>}
 */
const look = async runtime => {
  const { ctx, held } = runtime;

  await ctx.services.forwards.dropEnded();

  const forwards = await ctx.services.forwards.list();
  const wanted = new Map(forwards.map(forward => [forward.id, forward]));

  for (const [id, item] of held) {
    const next = wanted.get(id);

    if (next && next.changedAt === item.forward.changedAt) {
      // Its token is another one once the machine joined.
      item.forward = next;
      continue;
    }

    item.controller.abort();
    await item.done;
    held.delete(id);
    await forgetState(ctx, id);
  }

  for (const [id, forward] of wanted) {
    if (!held.has(id)) {
      begin(runtime, forward);
    }
  }
};

/**
 * Holds the SSH connections to nodes that cannot open this primary, such as
 * one at home behind a router. On the leader only: one member of a cluster is
 * enough, and a machine has one port for them.
 *
 * @returns {Module} The module
 */
export const createForwardsModule = () => {
  /** @type {FastifyInstance['openEntrance']} */
  let openEntrance;
  /** @type {Map<string, Held>} */
  const held = new Map();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void>} */
  let looking = Promise.resolve();

  return {
    name: 'forwards',
    leaderOnly: true,

    /**
     * Keeps the way to let a machine in.
     *
     * @param {FastifyInstance} app - The root Fastify instance
     * @returns {Promise<void>}
     */
    async rootRoutes(app) {
      openEntrance = app.openEntrance;
    },

    /**
     * Starts to hold the connections.
     *
     * @param {ModuleContext} ctx - The module context
     * @returns {Promise<void>}
     */
    async start(ctx) {
      const log = ctx.log.child({ component: 'forwards' });
      const runtime = { ctx, log, openEntrance, held };

      /**
       * Logs a failed look; the next one tries again.
       *
       * @param {unknown} error - What it threw
       * @returns {void}
       */
      const onError = error =>
        log.warn({ err: error }, 'could not look at the SSH connections');

      await forgetStates(ctx);
      timer = every(
        LOOK_MS,
        () => {
          looking = look(runtime);

          return looking;
        },
        onError
      );
    },

    /**
     * Ends every connection. The nodes come back once a leader holds them.
     *
     * @returns {Promise<void>}
     */
    async stop() {
      clearInterval(timer);
      await Promise.allSettled([looking]);

      for (const { controller } of held.values()) {
        controller.abort();
      }

      await Promise.all(held.values().map(({ done }) => done));
      held.clear();
    },
  };
};
