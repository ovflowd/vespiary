import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isNotFound } from '#core/file-entry.mjs';

import { MAX_READ_BYTES, SEEN_LIMIT } from './constants.mjs';

/** @import { LineParser, UsageEntry } from '#providers/types.d.ts' */
/** @import { TranscriptCursor } from './types.d.ts' */

/**
 * Where the interactive CLI keeps the transcripts of the sessions it runs in
 * `cwd`, or null when Vespiary does not read that provider's transcripts.
 * Interactive CLIs print no usage the controller could parse, so this is the
 * only way to count a tmux session's tokens; only Claude Code's transcripts are
 * read (`<config dir>/projects/<cwd with every character but letters and digits
 * as ->/*.jsonl`).
 *
 * @param {string} providerId - The provider
 * @param {Record<string, string>} env - The session's environment
 * @param {string} cwd - The session's working directory
 * @returns {string | null} The transcript directory
 */
export const transcriptDir = (providerId, env, cwd) => {
  if (providerId !== 'claude') {
    return null;
  }

  const configDir =
    env.CLAUDE_CONFIG_DIR ?? (env.HOME ? join(env.HOME, '.claude') : null);

  return configDir
    ? join(configDir, 'projects', cwd.replaceAll(/[^a-zA-Z0-9]/g, '-'))
    : null;
};

/**
 * The transcript files of a directory.
 *
 * @param {string} dir - The transcript directory
 * @returns {Promise<string[]>} Their names; empty when the directory is missing
 */
const listTranscripts = async dir => {
  try {
    const names = await readdir(dir);

    return names.filter(name => name.endsWith('.jsonl'));
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }

    throw error;
  }
};

/**
 * A cursor at the end of what `dir` holds now: usage written before the session
 * started is not its usage.
 *
 * @param {string} dir - The transcript directory
 * @returns {Promise<TranscriptCursor>} The cursor
 */
export const startCursor = async dir => {
  /** @type {Record<string, number>} */
  const offsets = {};
  const names = await listTranscripts(dir);
  for (const name of names) {
    const info = await stat(join(dir, name));
    offsets[name] = info.size;
  }

  return { dir, offsets, seen: [] };
};

/**
 * The complete lines of `file` after `from`, and the offset after the last of
 * them. A file that shrank was rewritten, so it is read from its start.
 *
 * @param {string} file - A transcript file
 * @param {number} from - The offset already read
 * @param {boolean} discard - Whether to skip the rest of an oversized line
 * @returns {Promise<{ text: string, next: number, discarding: boolean }>} The
 * new lines and where to resume
 */
const readLines = async (file, from, discard) => {
  await using handle = await open(file, 'r');
  const info = await handle.stat();
  const start = info.size < from ? 0 : from;
  const discarding = discard && info.size >= from;
  const length = Math.min(info.size - start, MAX_READ_BYTES);
  if (length <= 0) {
    return { text: '', next: start, discarding };
  }

  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  const chunk = buffer.subarray(0, bytesRead);
  const end = chunk.lastIndexOf(0x0a);
  if (end === -1) {
    // A full chunk with no newline cannot become a line within the read limit.
    const skip = discarding || bytesRead === MAX_READ_BYTES;
    return {
      text: '',
      next: skip ? start + bytesRead : start,
      discarding: skip,
    };
  }

  const first = discarding ? chunk.indexOf(0x0a) + 1 : 0;
  return {
    text: chunk.subarray(first, end).toString('utf8'),
    next: start + end + 1,
    discarding: false,
  };
};

/**
 * Reads what was appended since `cursor` and returns the usage of the messages
 * it had not seen, once per message.
 *
 * @param {TranscriptCursor} cursor - Where the last read stopped
 * @param {LineParser} parseLine - The adapter's stream parser, which reads
 * these lines too
 * @returns {Promise<{ entries: UsageEntry[], cursor: TranscriptCursor }>} The
 * new usage and the moved cursor
 */
export const readTranscriptUsage = async (cursor, parseLine) => {
  /** @type {Record<string, number>} */
  const offsets = { ...cursor.offsets };
  const seen = new Set(cursor.seen);
  const discards = new Set(cursor.discards);
  /** @type {UsageEntry[]} */
  const entries = [];
  const names = await listTranscripts(cursor.dir);
  for (const name of names) {
    const { text, next, discarding } = await readLines(
      join(cursor.dir, name),
      offsets[name] ?? 0,
      discards.has(name)
    );
    offsets[name] = next;
    if (discarding) {
      discards.add(name);
    } else {
      discards.delete(name);
    }

    for (const line of text.split('\n')) {
      const usage = parseLine(line)?.usage;
      if (usage?.scope !== 'partial' || !usage.id || seen.has(usage.id)) {
        continue;
      }

      seen.add(usage.id);
      entries.push(...usage.entries);
    }
  }

  return {
    entries,
    cursor: {
      dir: cursor.dir,
      offsets,
      seen: [...seen].slice(-SEEN_LIMIT),
      ...(discards.size ? { discards: [...discards] } : {}),
    },
  };
};
