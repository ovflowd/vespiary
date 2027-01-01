import { hash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { MINUTE_MS } from '#core/constants.mjs';

import { CHECK_WAIT_FILE, CHECK_WAIT_MAX_MS } from './constants.mjs';

/** @import { Server } from 'node:net' */
/** @import { AgentIo, Supervisor, WrapperRun } from './types.d.ts' */

/** A test suite uses many cores by itself. */
const CORES_PER_SLOT = 8;
/** One slow check must not be all a small node can run. */
const MIN_SLOTS = 2;
/** After this long the checks run anyway: a late check is better than none,
 * and nothing that holds a slot can stop the queue. */
const WAIT_MS = 10 * MINUTE_MS;
const POLL_MS = 2000;

/** @returns {number} How many jobs of this node run their checks at once */
export const checkSlots = () =>
  Math.max(MIN_SLOTS, Math.floor(cpus().length / CORES_PER_SLOT));

/** A name in the abstract socket namespace, which the kernel frees when its
 * process ends, however it ends.
 * @param {string} name - Without the leading NUL
 * @returns {Promise<Server|'taken'|null>} The holder, or null where the name
 * cannot be had at all */
const claim = name =>
  new Promise(
    /** @param {(value: Server|'taken'|null) => void} resolve - Settles */ resolve => {
      const server = createServer(socket => socket.destroy());
      server.once('error', error => {
        const { code } = /** @type {NodeJS.ErrnoException} */ (error);
        resolve(code === 'EADDRINUSE' ? 'taken' : null);
      });
      server.listen(`\0${name}`, () => {
        server.unref();
        resolve(server);
      });
    }
  );

const none = {
  /** Nothing is held. */
  [Symbol.dispose]() {},
};

/**
 * Waits until fewer than `slots` holders of the same key run, so that the checks
 * of all jobs do not start on top of each other. Without Linux there is no
 * limit.
 *
 * @param {{ key: string, slots: number, stopped: () => boolean, note: (line:
 * string) => void, onWait?: () => Promise<() => Promise<void>>, waitMs?:
 * number, pollMs?: number }} options - What shares the limit, when to give up,
 * where to say what happens, and what to do for as long as it has to wait
 * @returns {Promise<Disposable>} Frees the slot
 */
export const takeSlot = async ({
  key,
  slots,
  stopped,
  note,
  onWait,
  waitMs = WAIT_MS,
  pollMs = POLL_MS,
}) => {
  if (process.platform !== 'linux') {
    return none;
  }

  const id = hash('sha256', key).slice(0, 16);
  const start = Date.now();
  let told = -Infinity;
  await using waiting = new AsyncDisposableStack();
  while (!stopped()) {
    for (let slot = 0; slot < slots; slot++) {
      const held = await claim(`vespiary-check/${id}/${slot}`);
      if (held === null) {
        return none;
      }
      if (held !== 'taken') {
        return {
          /** Frees the name. */
          [Symbol.dispose]() {
            held.close();
          },
        };
      }
    }
    const waited = Date.now() - start;
    if (waited >= waitMs) {
      note('No check slot came free in time, so the checks run now');
      break;
    }
    if (onWait && told === -Infinity) {
      const done = await onWait();
      waiting.defer(done);
    }
    // Also keeps a job that only waits from counting as stalled.
    if (waited - told >= MINUTE_MS) {
      told = waited;
      note(`Waiting while the checks of ${slots} other jobs run on this node`);
    }
    await sleep(pollMs);
  }
  return none;
};

/** Tells the daemon that the job waits. Without that the wait only counts
 * against the job's time limit, so a failure here is not the job's.
 * @param {WrapperRun} run - Launch
 * @returns {Promise<() => Promise<void>>} Takes it back */
const markWait = async run => {
  const file = join(run.files.dir, CHECK_WAIT_FILE);
  try {
    await writeJsonAtomic(
      file,
      { attempt: run.spec.attempt },
      { mode: run.mode }
    );
  } catch {
    // The job's own folder, which a full disk or another job can spoil.
  }
  /** Takes the mark back, as far as the folder still lets it. */
  return async () => {
    try {
      await rm(file, { force: true });
    } catch {
      // The daemon holds the deadline no longer than `CHECK_WAIT_MAX_MS`.
    }
  };
};

/** A job's turn to run its checks: a slot of the node, and then their time
 * limit, so that waiting costs them none of it.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Stop requests, and what the limit stops
 * @param {AgentIo['output']} output - Job log
 * @returns {Promise<Disposable>} Ends the limit and frees the slot */
export const checkTurn = async (run, supervisor, output) => {
  const commands = run.spec.checks ?? run.spec.gate?.commands ?? [];
  let slot = none;
  // A gate can be only push hooks, which nothing has to wait for.
  if (commands.length) {
    const from = Date.now();
    const waited = run.checkWaitedMs ?? 0;
    slot = await takeSlot({
      // The jobs folder: one for each installation on a node.
      key: dirname(run.files.dir),
      slots: checkSlots(),
      /** @returns {boolean} Whether the job is over */
      stopped: () => supervisor.reason !== 'exit',
      /** @param {string} line - What happens
       * @returns {unknown} Nothing of use */
      note: line => output.write(`[vespiary] ${line}\n`),
      /** @returns {Promise<() => Promise<void>>} Ends the mark */
      onWait: () => markWait(run),
      waitMs: Math.min(WAIT_MS, CHECK_WAIT_MAX_MS - waited),
    });
    run.checkWaitedMs = waited + Date.now() - from;
  }
  const timer = setTimeout(
    () => supervisor.stop('timeout'),
    run.spec.timeoutMs
  );
  return {
    /** Ends both. */
    [Symbol.dispose]() {
      clearTimeout(timer);
      slot[Symbol.dispose]();
    },
  };
};
