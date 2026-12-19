import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { invalid } from '#core/errors.mjs';

import { bind, clientOptions } from '../context.mjs';
import { readValueArg } from '../input.mjs';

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
      'list, search, create, update, pin, archive, approve, reject, delete, export, preview or import'
    )
    .argument('[json]', 'JSON object, @file or - for stdin', '{}')
    .argument('[path]', 'Markdown file or notes folder for preview or import');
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

/** Read local files only, skipping symlinks and hidden directories.
 * @param {string} path - File or folder
 */
const readNotes = async path => {
  const files = [];
  const paths = [path];
  let bytes = 0;
  for (const entry of paths) {
    const info = await lstat(entry);
    if (info.isDirectory()) {
      const names = await readdir(entry);
      for (const name of names.toSorted()) {
        if (!name.startsWith('.')) {
          paths.push(join(entry, name));
        }
      }
    } else if (info.isFile() && /\.md$/i.test(entry)) {
      bytes += info.size;
      if (bytes > 800000 || files.length >= 500) {
        throw invalid('Too many Markdown files or bytes');
      }
      const text = await readFile(entry, 'utf8');
      files.push({ name: basename(entry), text });
    }
  }
  if (!files.length) {
    throw invalid('No Markdown files found');
  }
  return files;
};
