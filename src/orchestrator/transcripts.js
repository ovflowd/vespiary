import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { isNotFound } from "../core/fs.js";

/** @import { ProviderEvent, UsageEntry } from '../providers/types.js' */

const SEEN_LIMIT = 500;
const MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * @typedef {object} TranscriptCursor
 * @property {string} dir
 * @property {Record<string, number>} offsets   bytes already read, per file name
 * @property {string[]} seen                   recent message ids: one message spans several lines
 */

/**
 * Where the interactive CLI keeps the transcripts of the sessions it runs in `cwd`, or null when Vespiary does not read
 * that provider's transcripts. Interactive CLIs print no usage the controller could parse, so this is the only way to
 * count a tmux session's tokens; only Claude Code's transcripts are read (`<config dir>/projects/<cwd with every
 * character but letters and digits as ->/*.jsonl`).
 * @param {string} providerId
 * @param {Record<string, string>} env  the session's environment
 * @param {string} cwd
 */
export function transcriptDir(providerId, env, cwd) {
  if (providerId !== "claude") return null;
  const configDir = env.CLAUDE_CONFIG_DIR ?? (env.HOME ? join(env.HOME, ".claude") : null);
  return configDir ? join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")) : null;
}

/** @param {string} dir */
async function listTranscripts(dir) {
  try {
    const names = await readdir(dir);
    return names.filter((name) => name.endsWith(".jsonl"));
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/**
 * A cursor at the end of what `dir` holds now: usage written before the session started is not its usage.
 * @param {string} dir
 * @returns {Promise<TranscriptCursor>}
 */
export async function startCursor(dir) {
  /** @type {Record<string, number>} */
  const offsets = {};
  const names = await listTranscripts(dir);
  for (const name of names) {
    const info = await stat(join(dir, name));
    offsets[name] = info.size;
  }
  return { dir, offsets, seen: [] };
}

/**
 * The complete lines of `file` after `from`, and the offset after the last of them.
 * @param {string} file
 * @param {number} from
 */
async function readLines(file, from) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    const start = info.size < from ? 0 : from;
    const length = Math.min(info.size - start, MAX_READ_BYTES);
    if (length <= 0) return { text: "", next: start };
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (end === -1) return { text: "", next: start };
    return { text: buffer.subarray(0, end).toString("utf8"), next: start + end + 1 };
  } finally {
    await handle.close();
  }
}

/**
 * Reads what was appended since `cursor` and returns the usage of the messages it had not seen, once per message.
 * @param {TranscriptCursor} cursor
 * @param {(line: string) => ProviderEvent | null} parseLine  the adapter's stream parser, which reads these lines too
 * @returns {Promise<{ entries: UsageEntry[], cursor: TranscriptCursor }>}
 */
export async function readTranscriptUsage(cursor, parseLine) {
  /** @type {Record<string, number>} */
  const offsets = { ...cursor.offsets };
  const seen = new Set(cursor.seen);
  /** @type {UsageEntry[]} */
  const entries = [];
  const names = await listTranscripts(cursor.dir);
  for (const name of names) {
    const { text, next } = await readLines(join(cursor.dir, name), offsets[name] ?? 0);
    offsets[name] = next;
    for (const line of text.split("\n")) {
      const usage = parseLine(line)?.usage;
      if (usage?.scope !== "partial" || !usage.id || seen.has(usage.id)) continue;
      seen.add(usage.id);
      entries.push(...usage.entries);
    }
  }
  return { entries, cursor: { dir: cursor.dir, offsets, seen: [...seen].slice(-SEEN_LIMIT) } };
}
