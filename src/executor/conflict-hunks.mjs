/** @import * as oxfmt from 'oxfmt' */
/** @import { ListEdit } from './markdown-list-edits.mjs' */
import { basename, dirname, join } from 'node:path';

import { conflict, isVespiaryError } from '#core/errors.mjs';

import { pinFolder, readPinned, replacePinned } from './checkout-files.mjs';
import { linesBefore, markedConflicts } from './conflict-markers.mjs';
import { MAX_CONFLICT_BYTES, CONFLICT_NEWLINE } from './constants.mjs';
import { MergeConflictError } from './git.mjs';
import {
  listDocument,
  listDocuments,
  verifiedListEdits,
} from './markdown-list-edits.mjs';

/** @typedef {{path:string,main:string,incoming:string,base?:string,before:string,after:string,resolution?:string,verifiedList?:boolean}} Hunk */
/** @typedef {{files:string[],hunks:Hunk[],intent:string,targetLog?:string,equivalent?:boolean,diff?:string,comparison?:string,generate?:boolean,applied?:string[]}} ReplayReport */
/** @typedef {(args:string[],input?:string)=>Promise<string>} Run - Git with these arguments and standard input */

/** Reject ambiguous paths, links and lossy text decoding. Only the directories
 * above the checkout may be links. Other processes can change the checkout
 * meanwhile, so neither side of the edit goes by path.
 * @param {string} root - Job checkout
 * @param {string} path - Index path
 * @param {(text:string)=>Promise<string>} edit - Replacement */
export async function rewrite(root, path, edit) {
  await using stack = new AsyncDisposableStack();
  const { file, bytes, mode } = await conflictFile(stack, root, path);
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  if (text.includes('\0')) {
    throw conflict('Binary conflict');
  }
  const updated = await edit(text);
  if (updated !== text) {
    await replacePinned(file, updated, mode);
  }
}

/** Keep the parent pinned while reading and replacing a conflict file.
 * @param {AsyncDisposableStack} stack - How long the file can be reached
 * @param {string} root - Job checkout
 * @param {string} path - Index path
 * @returns {Promise<{ bytes: Buffer; mode: number; file: string; }>}
 * The pinned file and its current contents for editing.
 */
const conflictFile = async (stack, root, path) => {
  try {
    const folder = await pinFolder(stack, root, dirname(path));
    const file = join(folder, basename(path));
    const contents = await readPinned(file, MAX_CONFLICT_BYTES);
    return { file, ...contents };
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    throw conflict(`Unsafe conflict file: ${message}`, undefined, error);
  }
};

/** Keep continuation lines with their list item and reject mixed prose.
 * @param {string} text - One side of a conflict
 * @returns {string[]|undefined} Its list entries with their wrapped and nested lines, unknown if it holds anything else */
const listEntries = text => {
  const parts = text.split(/^(?=[-*+]\s)/m).filter(part => part.trim());
  const complete = parts.every(part =>
    part
      .split('\n')
      .every((line, i) => (i ? /^(?:\s|$)/ : /^[-*+]\s/).test(line))
  );
  return complete ? parts.map(part => part.trimEnd()) : undefined;
};

/** Recognize both imports and entries of the migration registry.
 * @param {string} line - Of the list of migrations
 * @returns {boolean} Whether it imports or names one */
const isMigrationLine = line => {
  const file = /^import [^'"]* from ['"]([^'"]*)['"];?$/.exec(line)?.[1];
  return file ? /\d_/.test(file) : /^\s*\w+,$/.test(line);
};

/** Combine independent additions only for recognized list formats.
 * @param {Hunk} h - Conflict in which both sides only add something
 * @returns {string|undefined} The entries of the target as they are, then the new ones */
export const combined = ({ path, main, incoming, after }) => {
  if (path === 'src/store/migrations/index.mjs') {
    const left = main.trimEnd().split(CONFLICT_NEWLINE);
    const right = incoming.trimEnd().split(CONFLICT_NEWLINE);
    const known = new Set(left);
    return [...left, ...right].every(isMigrationLine)
      ? `${[...left, ...right.filter(s => !known.has(s))].join('\n')}\n`
      : undefined;
  }
  // Git leaves out what both sides end with, which can be the rest of an entry.
  const first = after.search(/\S/);
  if (!/\.md$/i.test(path) || (first > 0 && after[first - 1] !== '\n')) {
    return;
  }
  const left = listEntries(main);
  const right = listEntries(incoming);
  if (left && right) {
    const known = new Set(left);
    const added = right.filter(entry => !known.has(entry));
    const end = main.trimEnd().length;
    const all = end ? [main.slice(0, end), ...added] : added;
    return all.join('\n') + (main.slice(end) || '\n');
  }
};

/** @returns {Promise<typeof oxfmt|null>} Only a development checkout has it */
const loadFormatter = async () => {
  try {
    const formatter = await import('oxfmt');
    return formatter;
  } catch {
    return null;
  }
};

/** Looked for once and not for each conflict.
 * @type {ReturnType<typeof loadFormatter>|undefined} */
let formatting;

/** @param {Hunk} h - Two conflicting edits
 * @param {string} base - What both sides changed, empty for two additions
 * @returns {Promise<string | undefined>}
 * A resolution whose sides can be combined safely, or undefined for a manual decision.
 */
const deterministic = async (h, base) => {
  const { path, main, incoming } = h;
  const both = base ? undefined : combined(h);
  if (both) {
    return both;
  }
  const left = main.trimEnd().split(CONFLICT_NEWLINE);
  const right = incoming.trimEnd().split(CONFLICT_NEWLINE);
  const lines = [...left, ...right];
  if (!/\.[cm]?[jt]sx?$/.test(path) || lines.some(s => s.includes('`'))) {
    return;
  }
  if (
    lines.every(s => /^import .+ from /.test(s)) &&
    left.toSorted().join('\n') === right.toSorted().join('\n')
  ) {
    return main;
  }
  formatting ??= loadFormatter();
  const formatter = await formatting;
  if (formatter) {
    const a = await formatter.format(path, main);
    const b = await formatter.format(path, incoming);
    if (!a.errors.length && !b.errors.length && a.code === b.code) {
      return main;
    }
  }
};

/** Keep the conflict's line endings, so the next line is never swallowed.
 * @param {string|undefined} resolution - Replacement
 * @param {string} block - Conflict being replaced
 * @returns {string}
 * Replacement text with the original boundary newline preserved.
 */
export const terminated = (resolution, block) => {
  if (!resolution) {
    return '';
  }
  const eol = block.includes('\r\n') ? '\r\n' : '\n';
  const text = resolution.replaceAll(/\r?\n/g, eol);
  return !block.endsWith('\n') || text.endsWith(eol) ? text : text + eol;
};

/**
 * @param {string} text - One side of a conflict
 * @returns {Set<string>} Distinct nonblank lines for comparison.
 */
const lineSet = text =>
  new Set(text.split(CONFLICT_NEWLINE).filter(s => s.trim()));

/** Whether the reviewed side alone loses what the target changed.
 * @param {Hunk} h - Two conflicting edits
 * @param {string} base - What both sides changed
 * @returns {boolean}
 * True if taking the reviewed side would drop a target addition or restore a target deletion.
 */
const dropsMain = ({ main, incoming }, base) => {
  // Git already took lines both sides added, which can leave no target text.
  if (!main.trim() && !base.trim()) {
    return false;
  }
  const before = lineSet(base);
  const target = lineSet(main);
  const reviewed = lineSet(incoming);
  const added = target.difference(before);
  const removed = before.difference(target);
  // Only the order or repetition changed, which line sets cannot follow.
  if (!added.size && !removed.size) {
    return true;
  }
  return !added.isSubsetOf(reviewed) || !removed.isDisjointFrom(reviewed);
};

/**
 * @param {string} text - Side of a conflict
 * @returns {string[]} Nonblank lines with surrounding whitespace removed.
 */
const trimmed = text =>
  text
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);

/** Lines only the base has were removed by the target, or come from an
 * unlanded parent nobody approved. The reviewed side shows them as context.
 * @param {string} resolution - Proposed replacement
 * @param {Hunk} h - Two conflicting edits
 * @param {string} base - What both sides changed
 * @returns {boolean} True when a line absent from both approved sides reappears.
 */
const restoresBase = (resolution, { main, incoming }, base) => {
  const target = new Set(trimmed(main));
  const before = Map.groupBy(trimmed(base), s => s);
  const reviewed = Map.groupBy(trimmed(incoming), s => s);
  return trimmed(resolution).some(line => {
    const known = before.get(line)?.length ?? 0;
    const approved = (reviewed.get(line)?.length ?? 0) > known;
    return known > 0 && !target.has(line) && !approved;
  });
};

/** Refuse a proposal that discards either side.
 * @param {string} resolution - Proposed replacement
 * @param {Hunk} h - Two conflicting edits
 * @param {string} [base] - What both sides changed */
export const checkAnswer = (resolution, h, base = h.base ?? '') => {
  const answer = resolution.trim();
  const reviewed = h.incoming.trim() || base.trim();
  if (
    !answer ||
    (reviewed && answer === h.main.trim()) ||
    answer.includes('\0')
  ) {
    throw conflict('Repair dropped reviewed work');
  }
  if (answer === h.incoming.trim() && dropsMain(h, base)) {
    throw conflict('Repair dropped the target change');
  }
  if (restoresBase(resolution, h, base)) {
    throw conflict(
      'Repair restored lines that neither the target nor the reviewed change adds'
    );
  }
};

/** Rebuild from the original marker boundaries, never from model-supplied paths.
 * @param {string} text - Git diff3 style
 * @param {string} path - Repository path
 * @param {Hunk[]} hunks - Evidence
 * @param {{answers?:string[],originals?:string[]}} [evidence] - Ordered replacements and original Markdown documents
 * @returns {Promise<string>}
 * The full file text, retaining original text outside the hunks.
 */
export async function resolveHunks(text, path, hunks, evidence = {}) {
  const { answers = [], originals } = evidence;
  /** @type {ListEdit[]} */
  const edits = [];
  let cursor = 0;
  let out = '';
  for (const [ours, middle, divider, theirs] of markedConflicts(text)) {
    const { start } = ours;
    const { end } = theirs;
    const base = text.slice(middle.end, divider.start);
    const h = {
      path,
      main: text.slice(ours.end, middle.start),
      incoming: text.slice(divider.end, theirs.start),
      base,
      before: linesBefore(text, start),
      after: text.slice(end),
    };
    const automatic = await deterministic(h, base);
    // Limit the report only after checking the entire shared suffix.
    h.after = h.after.split('\n', 3).join('\n');
    const resolution = automatic ?? answers.shift();
    if (resolution !== undefined && automatic === undefined) {
      checkAnswer(resolution, h, base);
    }
    hunks.push({ ...h, resolution });
    const block = text.slice(start, end);
    const replacement = terminated(resolution, block);
    out += text.slice(cursor, start) + replacement;
    cursor = end;
    edits.push({ ...h, start, end, resolution: replacement });
  }
  out += text.slice(cursor);
  if (/^(?:<{7}|\|{7}|={7}|>{7})(?:\s|$)/m.test(out)) {
    throw conflict('Unsupported conflict markers');
  }
  const verified = await verifiedListEdits(text, edits, originals);
  for (const [index, edit] of edits.entries()) {
    if (verified.has(edit.start)) {
      hunks[hunks.length - edits.length + index].verifiedList = true;
    }
  }
  return out;
}

/** Three-way merge of a conflicted file's mode.
 * @param {string} stages - Unmerged index entries of one path
 * @returns {string} The mode to record */
export function mergedMode(stages) {
  const [base, main, incoming] = [1, 2, 3].map(
    stage => new RegExp(`^(\\d+) \\w+ ${stage}\\t`, 'm').exec(stages)?.[1]
  );
  const regular = new Set(['100644', '100755']);
  if (
    !main ||
    !incoming ||
    !regular.has(main) ||
    !regular.has(incoming) ||
    (main !== incoming && main !== base && incoming !== base)
  ) {
    throw conflict('Unsupported deletion or mode conflict');
  }
  return main === base ? incoming : main;
}

/** Whether the rules above merge a file without help.
 * @param {Run} run - Git in the repository
 * @param {string} path - File in conflict
 * @param {{tree:string,entries:string[]}} merge - Git's result and the file's index entries
 * @returns {Promise<boolean>}
 * False when a hunk remains unresolved or the file cannot be inspected.
 */
const mergesAlone = async (run, path, { tree, entries }) => {
  try {
    mergedMode(entries.join('\n'));
    const text = await listDocument(run, `${tree}:${path}`);
    if (text === undefined) {
      return false;
    }
    const originals = await listDocuments(run, path, entries);
    /** @type {Hunk[]} */
    const hunks = [];
    await resolveHunks(text, path, hunks, { originals });
    return hunks.every(
      h =>
        h.resolution !== undefined && (!/\.md$/i.test(path) || h.verifiedList)
    );
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
      throw error;
    }
    return false;
  }
};

/** What somebody has to resolve before work can join the target. Entries that
 * both sides added to a list, such as a changelog, are not part of it.
 * @param {Run} run - Git in the repository
 * @param {string} target - Newest target commit
 * @param {string} work - Finished work
 * @returns {Promise<string[]>} Files with a real conflict */
export async function openConflicts(run, target, work) {
  let merge;
  try {
    await run([
      '-c',
      'merge.conflictStyle=zdiff3',
      'merge-tree',
      '--write-tree',
      '-z',
      '--no-messages',
      target,
      work,
    ]);
    return [];
  } catch (error) {
    if (!(error instanceof MergeConflictError)) {
      throw error;
    }
    merge = error;
  }
  const { tree } = merge;
  const files = Map.groupBy(merge.entries, entry =>
    entry.slice(entry.indexOf('\t') + 1)
  );
  if (!files.size) {
    // Git names no file when two directory renames disagree.
    return ['renamed directories'];
  }
  const open = [];
  for (const [path, entries] of files) {
    const merged = await mergesAlone(run, path, { tree, entries });
    if (!merged) {
      open.push(path);
    }
  }
  return open;
}

/** @param {string[]} incoming - Added migrations in order
 * @param {string} existing - Migration files of the target
 * @returns {Map<string,string>} New names of the ones that collide */
const renumbered = (incoming, existing) => {
  let next = Math.max(
    0,
    ...Array.from(existing.matchAll(/\/(\d+)_/g), m => Number(m[1]))
  );
  const ids = new Map();
  for (const id of incoming) {
    const num = Number.parseInt(id, 10);
    next = Math.max(next + 1, num);
    if (next !== num) {
      ids.set(id, String(next).padStart(3, '0') + id.slice(id.indexOf('_')));
    }
  }
  return ids;
};

/** @param {Run} run - Literal pathspec Git
 * @param {string} root - Worktree
 * @param {string} base - Target commit
 * @param {ReplayReport} report - Changed files */
export async function renumber(run, root, base, report) {
  const dir = 'src/store/migrations/';
  const files = await run([
    'diff',
    '--cached',
    '--name-only',
    '--no-renames',
    '--diff-filter=A',
    base,
    '--',
    dir,
  ]);
  const incoming = Array.from(
    files.matchAll(/\/(\d+_\w+)\.mjs$/gm),
    m => m[1]
  ).toSorted();
  if (!incoming.length) {
    return;
  }
  const existing = await run(['ls-tree', '-r', '--name-only', base, '--', dir]);
  const ids = renumbered(incoming, existing);
  if (!ids.size) {
    return;
  }
  const changes = await run([
    'diff',
    '--cached',
    '--name-only',
    '-z',
    '--diff-filter=AM',
    base,
  ]);
  for (const path of changes
    .split('\0')
    .filter(p => p.startsWith(dir) || p.endsWith('.test.mjs'))) {
    await rewrite(root, path, async text => {
      const updated = text.replaceAll(/\b\d+_\w+\b/g, id => ids.get(id) ?? id);
      if (updated !== text) {
        report.files.push(path);
      }
      return updated;
    });
    await run(['update-index', '--', path]);
  }
  for (const [old, id] of ids) {
    const paths = [`${dir + old}.mjs`, `${dir + id}.mjs`];
    // Moving a submodule would write to the config its `.git` file names.
    await rewrite(root, paths[0], async text => text);
    await run(['mv', '--', ...paths]);
    report.files.push(...paths);
  }
}
