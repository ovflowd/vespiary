import { conflict, isVespiaryError } from '#core/errors.mjs';

import { combined, rewrite, terminated } from './conflict-hunks.mjs';
import { markedConflicts } from './conflict-markers.mjs';
import { MAX_CONFLICT_BYTES } from './constants.mjs';
import { verifiedListEdits } from './markdown-list-edits.mjs';
import { mergeTree } from './merge-work.mjs';

/** @import {WorkspaceContext,GitOptions} from './types.d.ts' */
/** @import {Run} from './conflict-hunks.mjs' */
/** @typedef {{entries:string[],base:string}} ListMerge */

/** A worktree merge puts the job first. Keep target entries first, as in
 * replay. Only replace a whole file of pure additions to Markdown lists.
 * @param {ListMerge} merge - Conflicted stages and expected target
 * @param {(path:string,edit:(text:string)=>Promise<string>)=>Promise<void>} replace - Apply a whole-file resolution
 * @returns {Promise<boolean>} Whether any conflict still needs attention
 */
async function resolveLists({ entries, base }, replace) {
  const files = Map.groupBy(entries, entry =>
    entry.slice(entry.indexOf('\t') + 1)
  );
  let pending = false;
  for (const [path, stages] of files) {
    if (
      !/\.md$/i.test(path) ||
      stages.length !== 3 ||
      !stages.every(entry => entry.startsWith('100644 '))
    ) {
      pending = true;
      continue;
    }
    try {
      await replace(path, async text => {
        let out = '';
        let cursor = 0;
        const edits = [];
        for (const [ours, middle, divider, theirs] of markedConflicts(text)) {
          const main = text.slice(divider.end, theirs.start);
          const incoming = text.slice(ours.end, middle.start);
          const after = text.slice(theirs.end);
          const merged = combined({ path, main, incoming, before: '', after });
          if (
            text.slice(theirs.start, theirs.end).trimEnd() !==
              `>>>>>>> ${base}` ||
            middle.end !== divider.start ||
            !merged ||
            !main.trim() ||
            !incoming.trim()
          ) {
            throw conflict('Ambiguous list edit');
          }
          const start = ours.start;
          const end = theirs.end;
          const resolution = terminated(merged, text.slice(start, end));
          edits.push({ start, end, main, incoming, resolution });
          out += text.slice(cursor, start) + resolution;
          cursor = theirs.end;
        }
        if (verifiedListEdits(text, edits).size !== edits.length) {
          throw conflict('Ambiguous list edit');
        }
        return out + text.slice(cursor);
      });
    } catch (error) {
      if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
        throw error;
      }
      pending = true;
    }
  }
  return pending;
}

/** @param {string} root - Checkout
 * @param {ListMerge} merge - Conflicted stages and expected target
 * @returns {Promise<boolean>} Whether any conflict still needs attention */
export function mergeLists(root, merge) {
  return resolveLists(merge, (path, edit) => rewrite(root, path, edit));
}

/** Replace a single blob and rebuild only its ancestor trees. The worktree
 * index already contains the fix and must never enter this comparison.
 * @param {Run} run - Worktree Git
 * @param {string} tree - Original root
 * @param {string} path - Conflicted file
 * @param {string} text - Resolved contents
 * @returns {Promise<string>} Updated root */
async function replaceBlob(run, tree, path, text) {
  const blob = await run(['hash-object', '-w', '--stdin'], text);
  let id = blob.trim();
  const parts = path.split('/');
  while (parts.length) {
    const name = parts.pop();
    const parent = parts.length ? `${tree}:${parts.join('/')}` : tree;
    // Match by position and let Git quote the names for mktree, so even
    // unrelated paths with non-UTF-8 bytes survive the round trip.
    const names = await run(['ls-tree', '-z', '--name-only', parent]);
    const index = names.split('\0').indexOf(String(name));
    if (index < 0) {
      throw conflict('Missing comparison path');
    }
    const listing = await run(['-c', 'core.quotePath=true', 'ls-tree', parent]);
    const entries = listing.split('\n');
    entries[index] = entries[index].replace(/ [a-f0-9]+\t/, ` ${id}\t`);
    const updated = await run(['mktree', '--missing'], entries.join('\n'));
    id = updated.trim();
  }
  return id;
}

/** Resolve the same additions on the original reviewed work alone.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Worktree Git
 * @param {string} start - Reviewed work
 * @param {string} base - Updated target
 * @returns {Promise<string>} Comparison tree, retaining ambiguous conflicts */
export async function comparisonTree(context, options, start, base) {
  /** @type {Run} */
  const run = (args, input) => context.run(args, { ...options, input });
  const merge = await mergeTree(context, options, start, base);
  let { tree } = merge;
  await resolveLists({ entries: merge.entries, base }, async (path, edit) => {
    const blob = `${tree}:${path}`;
    const size = await run(['cat-file', '-s', blob]);
    if (Number(size) > MAX_CONFLICT_BYTES) {
      throw conflict('Oversized list conflict');
    }
    const text = await run(['cat-file', 'blob', blob]);
    if (text.includes('\0')) {
      throw conflict('Binary list conflict');
    }
    if (text.includes('\uFFFD')) {
      const original = await run(['rev-parse', blob]);
      const decoded = await run(['hash-object', '--stdin'], text);
      if (original.trim() !== decoded.trim()) {
        throw conflict('Unsupported list encoding');
      }
    }
    const resolved = await edit(text);
    tree = await replaceBlob(run, tree, path, resolved);
  });
  return tree;
}
