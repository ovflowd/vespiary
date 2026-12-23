import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { MaskedLog } from '#core/masked-log.mjs';
import { every } from '#core/schedule.mjs';
import { loginKeys } from '#providers/job-keys.mjs';

import { STDERR_POLL_MS, STOP_POLL_MS } from './constants.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { AgentIo, WrapperRun } from './types.d.ts' */

const CHUNK_BYTES = 64 * 1024;

/** How much of the bytes read last is compared with the file again. */
const CHECK_BYTES = 1024;

/**
 * A file without a name for a child's stderr. A CLI can exit right after it
 * wrote why it failed: a file holds all of it then, but a pipe only its first
 * part. A script can also open it as `/dev/stderr`, and a process that is left
 * behind can go on writing.
 *
 * @param {string} dir - Where its name is for a moment
 * @param {(chunk: Buffer) => void} take - Gets what is written to it
 * @returns {{ fd: number, drain: () => void, end: () => void }} The file, what
 * reads all that was written so far, and what reads the rest and closes it
 */
const openErrors = (dir, take) => {
  const path = join(dir, `stderr-${randomUUID()}`);
  const fd = openSync(path, 'ax+', 0o600);
  unlinkSync(path);
  let read = 0;
  let last = Buffer.alloc(0);

  /**
   * @param {number} at - Where to read
   * @param {number} length - How much
   * @returns {Buffer} What is there
   */
  const readAt = (at, length) => {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, readSync(fd, bytes, 0, length, at));
  };

  /**
   * A script that writes `> /dev/stderr` empties the file first. A longer file
   * is only looked at for its size, so none is read over and over.
   *
   * @param {number} size - The size of the file
   * @returns {boolean} Whether it was written anew since the last look
   */
  const isNew = size =>
    size < read ||
    (size <= CHUNK_BYTES &&
      !readAt(read - last.length, last.length).equals(last));

  /** Reads what is there now, even if a process keeps writing. */
  const drain = () => {
    try {
      const { size } = fstatSync(fd);
      if (isNew(size)) {
        read = 0;
        last = Buffer.alloc(0);
      }
      while (read < size) {
        const chunk = readAt(read, Math.min(size - read, CHUNK_BYTES));
        if (!chunk.length) {
          break;
        }
        read += chunk.length;
        last = Buffer.concat([last, chunk]).subarray(-CHECK_BYTES);
        take(chunk);
      }
    } catch {
      // A disk that cannot be read does not end the agent.
    }
  };
  const reading = every(
    STDERR_POLL_MS,
    async () => drain(),
    () => {}
  );

  return {
    fd,
    drain,
    /** Reads the rest and closes it. */
    end() {
      clearInterval(reading);
      drain();
      closeSync(fd);
    },
  };
};

/**
 * What one run of the agent prints on its way to the job's files. Its keys are
 * masked before anything is stored. A login can be renewed at any time, so its
 * tokens are read again and again.
 *
 * @param {WrapperRun} run - The launch
 * @param {AgentIo} io - The job's files, and the collector its stdout goes to
 * @returns {Promise<{ stderr: number, attach: (child: ChildProcess) => void, finish: () => Promise<void> }>}
 * Its stderr, what follows its process, and what stores the rest once it ended
 */
export const agentStreams = async (run, io) => {
  /** Learns the tokens the login has now. */
  const learn = async () => {
    const keys = await loginKeys(run.env, run.adapter);
    run.mask.add(keys);
  };
  await learn();
  const errors = new MaskedLog(run.mask, bytes => {
    try {
      writeFileSync(io.stderr.fd, bytes);
    } catch {
      // A full disk does not end the agent.
    }
  });
  const file = openErrors(run.files.dir, chunk => errors.write(chunk));
  io.leftovers.defer(() => {
    file.end();
    errors.flush();
  });

  // The next one tries again.
  const learning = every(STOP_POLL_MS, learn, () => {});

  return {
    stderr: file.fd,
    /** @param {ChildProcess} child - The agent */
    attach({ stdout }) {
      stdout?.on('data', chunk => io.collector.push(chunk, io.output));
    },
    /** Stores what is left. */
    async finish() {
      clearInterval(learning);
      await learn();
      io.collector.flush(io.output);
      file.drain();
      errors.flush();
    },
  };
};
