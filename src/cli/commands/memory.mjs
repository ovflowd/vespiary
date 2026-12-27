import { constants } from 'node:fs';
import fs, { lstat, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { bind, clientOptions } from '../context.mjs';
import { readValueArg } from '../input.mjs';

/** @import { FileHandle } from 'node:fs/promises' */
/** @import {Command} from 'commander' */
/** @import {Io} from '../types.d.ts' */

/**
 * Accept JSON from stdin so memory bodies need never enter shell history.
 * @param {Io} io - Streams
 * @param {Command} program - Root command
 */
export const registerMemoryCommands = (io, program) => {
  const command = program
    .command('memory')
    .description('manage reference memories')
    .argument(
      '<action>',
      'list, search, create, update, pin, archive, restore, history, approve, reject, merge, delete, export, preview or import'
    )
    .argument('[json]', 'JSON object, @file or - for stdin', '{}')
    .argument('[path]', 'Markdown file or notes folder for preview or import')
    .addHelpText(
      'after',
      '\nScopes: shared (Shared), project (Projects), person (Mine).\nList or search with {"scope":"project"} for all accessible projects. Add projectId to filter by one project. Creating a project memory requires projectId.\nReview suggestions with list {"status":"pending"}, then approve {"id":"mem_...","revision":"..."} with the revision from the list, or reject {"id":"mem_..."}.\nApprove or reject 1 to 32 together with {"reviews":[{"id":"mem_...","revision":"..."}]}. All must still be pending and unchanged.\nA note that nearly repeats an earlier one has repeats in the list: merge {"id":"mem_...","revision":"...","into":{"id":"mem_...","revision":"..."}} with both revisions.\nEarlier texts: history {"id":"mem_..."}, then restore {"id":"mem_...","version":1}. Without a version, restore brings an archived memory back.'
    );
  bind(io, clientOptions(command), async (ctx, action, arg, path) => {
    const raw = await readValueArg(ctx.io, arg);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw invalid('Expected memory JSON');
    }
    if (!data || typeof data !== 'object') {
      throw invalid('Expected memory object');
    }
    if (path) {
      if (!['preview', 'import'].includes(action)) {
        throw invalid('Unexpected file path');
      }
      data.files = await readNotes(resolve(ctx.io.cwd, path));
    }
    const client = await ctx.client();
    const response = await client.post('/memories', {
      ...data,
      action: action === 'search' ? 'list' : action,
    });
    ctx.out.result(response, value => {
      const text = value.markdown ?? JSON.stringify(value, null, 2);
      for (const line of text.split('\n')) {
        ctx.out.line(line);
      }
    });
  });
};

/** Reject links even when their target resolves back into the tree.
 * @param {string} path - Absolute path
 * @param {string} [opened] - Descriptor path where available
 */
const checkPath = async (path, opened = path) => {
  for (let part = path; ; part = dirname(part)) {
    const info = await lstat(part);
    if (info.isSymbolicLink()) {
      throw invalid('Symlinks are not allowed in Markdown imports');
    }
    if (dirname(part) === part) {
      break;
    }
  }
  const actual = await realpath(opened);
  if (actual !== path) {
    throw invalid('Markdown path changed or contains a symlink');
  }
};

/** Bound the read even if the file grows after stat.
 * @param {FileHandle} handle - Verified file
 * @param {number} remaining - Unused batch budget
 * @returns {Promise<Buffer<ArrayBuffer>>} The bytes read within the remaining batch budget.
 */
const readNote = async (handle, remaining) => {
  const { size } = await handle.stat();
  if (size > 800000) {
    throw invalid('Markdown file exceeds 800 KB');
  }
  if (size > remaining) {
    throw invalid('Markdown import exceeds 800 KB');
  }
  const buffer = Buffer.allocUnsafe(size + 1);
  let used = 0;
  while (used <= size) {
    const { bytesRead } = await handle.read(buffer, used, buffer.length - used);
    if (!bytesRead) {
      return buffer.subarray(0, used);
    }
    used += bytesRead;
  }
  throw invalid('Markdown file grew during import');
};

/** Stream entries so even a directory of unrelated files is bounded.
 * @param {string} path - Absolute file or folder
 * @returns {Promise<{ name: string; text: string; }[]>} Named note contents within the import budget.
 */
export const readNotes = async path => {
  await checkPath(path);
  /** @type {Map<string,string>} */
  const files = new Map();
  let bytes = 0;
  let entries = 0;
  /** @param {string} entry - Child path
   * @param {number} depth - Distance from root
   * @returns {Promise<void>} Completion
   */
  const visit = async (entry, depth) => {
    if (depth > 32) {
      throw invalid('Markdown import exceeds depth 32');
    }
    const info = await lstat(entry);
    if (info.isSymbolicLink()) {
      throw invalid('Symlinks are not allowed in Markdown imports');
    }
    if (!info.isDirectory() && !(info.isFile() && /\.md$/i.test(entry))) {
      return;
    }
    await using handle = await fs.open(
      entry,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const current = await handle.stat();
    if (
      info.dev !== current.dev ||
      info.ino !== current.ino ||
      info.isFile() !== current.isFile()
    ) {
      throw invalid('Markdown path changed during import');
    }
    const opened =
      process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : entry;
    await checkPath(entry, opened);
    if (current.isDirectory()) {
      const dir = await opendir(opened);
      for await (const child of dir) {
        if (++entries > 500) {
          throw invalid('Markdown import exceeds 500 entries');
        }
        if (!child.name.startsWith('.')) {
          await visit(join(entry, child.name), depth + 1);
        }
      }
      return;
    }
    const data = await readNote(handle, 800000 - bytes);
    bytes += data.length;
    files.set(entry, data.toString('utf8'));
  };
  await visit(path, 0);
  if (!files.size) {
    throw invalid('No Markdown files found');
  }
  return [...files]
    .toSorted(
      ([a], [b]) =>
        a.split(sep).length - b.split(sep).length || (a < b ? -1 : 1)
    )
    .map(([entry, text]) => ({ name: basename(entry), text }));
};
